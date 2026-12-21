import { describe, expect, it } from 'vitest'
import { memoryTable, watchKeysOf } from '../core/watchTable'
import { diagnostics } from './diagnostics'
import { compile } from './compile'
import { extractController } from './controller'
import { exportProgram, toPlcopenXml } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { LocalPlcLink } from './link/plcLink'
import { definitionAt, renameTag } from './tags'

const bank = `TYPE Io : STRUCT eye AT %I* : BOOL; lamp AT %Q* : BOOL; END_STRUCT; END_TYPE
FUNCTION_BLOCK Counter
VAR_INPUT enabled : BOOL; END_VAR
VAR bias : INT; END_VAR
VAR_OUTPUT n : INT; END_VAR
IF enabled THEN n := n + bias; END_IF;
END_FUNCTION_BLOCK
PROGRAM Bank
VAR c : Counter; pair : Io; words : ARRAY [1..3] OF INT; END_VAR
c(enabled := pair.eye);
pair.lamp := c.n > words[2];
END_PROGRAM
CONFIGURATION Cell
  RESOURCE Cpu ON PLC
    PROGRAM A : Bank;
    PROGRAM B : Bank;
  END_RESOURCE
  VAR_ACCESS
    Count : Cpu.A.c.n : INT READ_ONLY;
    Gain : Cpu.A.c.bias : INT READ_WRITE;
    Limit : A.words[2] : INT READ_WRITE;
    Seen : Cpu.%IX0.0 : BOOL;
  END_VAR
  VAR_CONFIG
    Cpu.A.c : Counter := (bias := 2, n := 40);
    Cpu.A.words : ARRAY [1..3] OF INT := [0, 41, 9];
    Cpu.B.c.bias : INT := 3;
    Cpu.A.pair.eye AT %IX0.0 : BOOL;
    Cpu.A.pair.lamp AT %QX0.1 : BOOL;
    Cpu.B.pair.eye AT %IX0.2 : BOOL;
    Cpu.B.pair.lamp AT %QX0.3 : BOOL;
  END_VAR
END_CONFIGURATION`

const aggregates = `TYPE Channel : STRUCT
  n : INT;
  flags : ARRAY [-1..0] OF BOOL;
  label : STRING[5];
END_STRUCT;
Row : ARRAY [1..2] OF Channel;
END_TYPE
PROGRAM Relay
VAR channels : Row; matrix : ARRAY [0..1, -1..0] OF INT; END_VAR
channels[2].n := channels[2].n + matrix[1,-1];
END_PROGRAM
CONFIGURATION Cell
  RESOURCE CPU ON PLC
    PROGRAM Unit1 : Relay;
  END_RESOURCE
  VAR_ACCESS
    PublicRow : CPU.Unit1.channels : Row READ_WRITE;
    Last : CPU.Unit1.channels[2] : Channel READ_ONLY;
    Selection : CPU.Unit1.matrix : ARRAY [0..1, -1..0] OF INT READ_WRITE;
  END_VAR
  VAR_CONFIG
    CPU.Unit1.channels[2].n : INT := 40;
    CPU.Unit1.matrix[1,-1] : INT := 2;
  END_VAR
END_CONFIGURATION`

const large = `TYPE Sample : STRUCT count : INT; END_STRUCT; END_TYPE
PROGRAM Recorder
VAR history : ARRAY [1..600] OF Sample; END_VAR
history[599].count := history[599].count + 1;
END_PROGRAM
CONFIGURATION Plant
  PROGRAM Line : Recorder;
  VAR_ACCESS
    InputLog : Line.history : ARRAY [1..600] OF Sample READ_WRITE;
    ViewLog : Line.history : ARRAY [1..600] OF Sample READ_ONLY;
  END_VAR
END_CONFIGURATION`

const relay = `PROGRAM Relay
VAR eye AT %I* : BOOL; lamp AT %Q* : BOOL; END_VAR
lamp := eye;
END_PROGRAM
CONFIGURATION Cell
  PROGRAM Unit1 : Relay;
  VAR_CONFIG
    Unit1.eye AT %IX0.0 : BOOL;
    Unit1.lamp AT %QX0.1 : BOOL;
  END_VAR
END_CONFIGURATION`

const controller = `PROGRAM Worker
VAR RETAIN n : INT := 3; END_VAR
VAR rate : INT := 2; END_VAR
n := n + rate;
END_PROGRAM
CONFIGURATION Cell
  RESOURCE CPU ON PLC
    PROGRAM Line : Worker;
  END_RESOURCE
  VAR_ACCESS
    Count : CPU.Line.n : INT READ_ONLY;
    Speed : Cpu.Line.Rate : INT READ_WRITE;
  END_VAR
  VAR_CONFIG
    CPU.Line.n : INT := 41;
    CPU.Line.rate : INT := 1;
  END_VAR
END_CONFIGURATION`

const bounded = `TYPE Percent : INT (0..100); END_TYPE
PROGRAM Control
VAR rate : Percent; END_VAR
VAR_OUTPUT result : INT; END_VAR
result := rate;
END_PROGRAM
CONFIGURATION Plant
RESOURCE CPU ON PLC
PROGRAM Feeder : Control;
END_RESOURCE
VAR_ACCESS
  Speed : CPU.Feeder.rate : Percent READ_WRITE;
  Current : CPU.Feeder.rate : Percent READ_ONLY;
END_VAR
VAR_CONFIG
  CPU.Feeder.rate : Percent := 70;
END_VAR
END_CONFIGURATION`

describe('typed configuration paths', () => {
  it('preflights the exact integer required by a configured subrange before any writes', () => {
    const link = new LocalPlcLink(bounded)
    const read = link.tagReader(['Feeder.result', 'Speed'], 'watch')!
    for (const value of [101, 0.25, 'bad']) {
      expect(() => link.write({ 'Feeder.result': 9, Speed: value })).toThrow(/outside Percent|exact integer/)
      expect(read()).toEqual([0, 70])
      expect(() => link.setForces({ Speed: value })).toThrow(/outside Percent|exact integer/)
    }
    link.write({ 'Feeder.result': 10, Speed: '99' })
    expect(read()).toEqual([10, 99])
    link.force('Speed', '88')
    expect(read()).toEqual([10, 88])
    link.setForces({ Speed: '75' })
    link.step({}, 0.01)
    expect(read()).toEqual([75, 75])
  })

  it('binds aggregate access names by leaf, preserving type, bounds and direction through ST and XML', () => {
    const xml = exportProgram(aggregates, 'plcopen-xml').content
    expect(xml).toContain('<accessVariable alias="PublicRow" instancePathAndName="CPU.Unit1.channels" direction="readWrite">')
    for (const src of [aggregates, importPlcopenXml(xml).source, importIecText(exportProgram(aggregates, 'iec-text').content).source]) {
      const p = compile(src)
      expect(p.get('PublicRow')).toBeUndefined()
      expect(p.get('PublicRow[2]')).toBeUndefined()
      expect(p.get('PublicRow[0].n')).toBeUndefined()
      expect(p.get('Selection[1]')).toBeUndefined()
      expect(p.get('Selection[1, -1]')).toBe(2)
      expect(p.varInfo('last.flags[-1]')).toEqual({ type: 'BOOL', constant: true })
      expect(p.varInfo('publicrow[2].Label')).toEqual({ type: 'STRING', constant: false })
      p.scan(0.01)
      expect(p.get('Last.n')).toBe(42)
      p.port('Last.n').set(-1)
      p.setInput('Last.flags[-1]', true)
      p.setInput('PublicRow', 0)
      expect(p.hold!({ 'Last.n': 5 }).size).toBe(0)
      expect(p.get('PublicRow[2].n')).toBe(42)
      expect(p.get('PublicRow[2].flags[-1]')).toBe(false)
      p.setInput('PublicRow[2].flags[-1]', true)
      p.port('publicRow[2].label').set('abcdef')
      p.port('Selection[1,-1]').set(-3)
      p.scan(0.01)
      expect(p.watch).toMatchObject({ 'Last.label': 'abcde', 'Last.flags[-1]': true, 'Last.n': 39, 'Unit1.channels[2].n': 39 })
      expect(p.memoryTypes['Selection[1,-1]']).toBe('INT')
    }
  })

  it('limits watch listings while resolving individual elements of a large alias', () => {
    const p = compile(large)
    p.port('InputLog[599].count').set(40)
    p.scan(0.01)
    p.setInput('ViewLog[599].count', 100)
    expect(p.get('viewlog[599].COUNT')).toBe(41)
    expect(p.port('ViewLog[599].count').get()).toBe(41)
    expect(p.varInfo('InputLog[601].count')).toBeUndefined()
    expect(p.get('InputLog[599].missing')).toBeUndefined()
    expect(p.watch['ViewLog[599].count']).toBeUndefined()
    expect(p.memory['ViewLog[599].count']).toBe(41)
    expect(p.memoryTypes['InputLog[599].count']).toBe('INT')
  })

  it('rejects a writable view containing a bound input and honors read-only access to the structure', () => {
    const src = bank.replace('VAR_ACCESS', 'VAR_ACCESS Inputs : A.pair : Io READ_ONLY;')
    expect(() => compile(src.replace('Io READ_ONLY', 'Io READ_WRITE'))).toThrow(/read-only/)
    const p = compile(src)
    p.setInput('%IX0.0', true)
    p.setInput('Inputs.eye', false)
    expect(p.get('Inputs.eye')).toBe(true)
    expect(p.varInfo('Inputs.eye')?.location).toBe('%IX0.0')
  })

  it('keeps the named subrange across configuration and access, including XML exchange', () => {
    const xml = exportProgram(bounded, 'plcopen-xml')
    for (const src of [bounded, importPlcopenXml(xml.content).source, exportProgram(bounded, 'iec-text').content]) {
      const p = compile(src)
      expect(p.get('Speed')).toBe(70)
      p.setInput('Speed', 100)
      p.scan(0.01)
      expect(p.get('Feeder.result')).toBe(100)
      p.port('Current').set(45)
      expect(p.get('Current')).toBe(100)
      expect(() => p.setInput('Speed', 101)).toThrow(/outside Percent/)
      expect(() => p.port('Speed').set('-1')).toThrow(/outside Percent/)
      expect(() => p.setInput('Speed', 0.25)).toThrow(/exact integer/)
      expect(() => p.setInput('Speed', 'bad')).toThrow(/exact integer/)
      expect(p.get('Feeder.rate')).toBe(100)
      p.restart!()
      expect(p.get('Speed')).toBe(70)
    }
    expect(() => compile(bounded.replace(':= 70', ':= 101'))).toThrow(/outside Percent/)
    expect(() => compile(bounded.replace('Percent READ_WRITE', 'INT READ_WRITE'))).toThrow(/has type Percent/)
  })

  it('aliases the original storage immediately and enforces the direction through every setter', () => {
    const p = compile(controller)
    expect(p.get('COUNT')).toBe(41)
    p.scan(0.01)
    expect(p.get('Count')).toBe(42)
    p.port('Count').set(-1)
    p.setInput('count', 100)
    expect(p.hold!({ Count: 11 }).size).toBe(0)
    expect(p.varInfo('Count')).toEqual({ type: 'INT', constant: true })
    expect(p.get('Line.n')).toBe(42)
    p.setInput('speed', 4)
    expect(p.get('Line.rate')).toBe(4)
    p.scan(0.01)
    expect(p.watch).toMatchObject({ Count: 46, 'Line.n': 46, Speed: 4 })
    p.setInput('Line.rate', 5)
    expect(p.port('speed').get()).toBe(5)
  })

  it('completes distinct addresses per instance and initializes nested block fields and indexed values', () => {
    const p = compile(bank)
    expect(p.inputs).toEqual(['%IX0.0', '%IX0.2'])
    expect(p.outputs).toEqual(['%QX0.1', '%QX0.3'])
    p.setInput('%i00.0', true)
    p.scan(0.01)
    expect(p.watch).toMatchObject({ Seen: true, Count: 42, 'A.c.n': 42, 'B.c.n': 0, Gain: 2, Limit: 41 })
    expect(p.get('%QX0.1')).toBe(true)
    p.port('Gain').set(4)
    p.setInput('Limit', 50)
    p.port('%IX0.2').set(true)
    p.scan(0.01)
    expect(p.watch).toMatchObject({ Count: 46, 'B.c.n': 3, Gain: 4, 'A.words[2]': 50 })
    expect(p.get('%QX0.1')).toBe(false)
    expect(p.port('%QX0.3').get()).toBe(true)
  })

  it('uses a completed input for a SINGLE trigger with no separate address storage', () => {
    const p = compile(relay.replace('PROGRAM Unit1', 'TASK OnRise(SINGLE := %IX0.0, PRIORITY := 1);\n  PROGRAM Unit1 WITH OnRise'))
    expect(p.bindable).toEqual([])
    expect(p.inputs).toEqual(['%IX0.0'])
    expect(p.varInfo('Unit1.eye')?.location).toBe('%IX0.0')
    p.setInput('%IX0.0', true)
    p.scan(0.01)
    expect(p.taskRan!(0)).toBe(true)
    expect(p.get('%QX0.1')).toBe(true)
    p.setInput('%IX0.0', false)
    p.scan(0.01)
    expect(p.taskRan!(0)).toBe(false)
    expect(p.get('%QX0.1')).toBe(true)
  })

  it('supports resource globals, direct access paths, constants and wide initializers', () => {
    const p = compile(`PROGRAM Worker VAR x AT %ML* : ULINT; END_VAR END_PROGRAM
CONFIGURATION Cell
  VAR_GLOBAL CONSTANT k : INT := 9; END_VAR
  RESOURCE CPU ON PLC
    VAR_GLOBAL shared : DINT; END_VAR
    PROGRAM Unit1 : Worker;
  END_RESOURCE
  VAR_ACCESS
    Result : CPU.shared : DINT READ_WRITE;
    DefaultK : k : INT;
    Large : %ML1 : ULINT READ_WRITE;
    Indicator : %QX2.0 : BOOL READ_WRITE;
  END_VAR
  VAR_CONFIG CPU.Unit1.x AT %ML1 : ULINT := ULINT#18446744073709551615; END_VAR
END_CONFIGURATION`)
    expect(p.get('Large')).toBe('18446744073709551615')
    expect(() => p.setInput('Large', Number.MAX_SAFE_INTEGER + 1)).toThrow(/exact integer/)
    p.setInput('DefaultK', 0)
    expect(p.get('DefaultK')).toBe(9)
    p.setInput('Result', -42)
    expect(p.get('shared')).toBe(-42)
    p.port('Indicator').set(true)
    expect(p.get('%QX2.0')).toBe(true)
    expect(p.outputs).toEqual(['%QX2.0'])
  })

  it('keeps exact integer checks on symbolic access to a located long word', () => {
    const p = compile(`PROGRAM Worker VAR x AT %ML0 : ULINT; END_VAR END_PROGRAM
CONFIGURATION Cell
  PROGRAM Unit1 : Worker;
  VAR_ACCESS Large : Unit1.x : ULINT READ_WRITE; END_VAR
END_CONFIGURATION`)
    p.setInput('Large', '9007199254740993')
    expect(() => p.port('Large').set(Number.MAX_SAFE_INTEGER + 1)).toThrow(/exact integer/)
    expect(p.get('%ML0')).toBe('9007199254740993')
  })
})

it('includes configured defaults in cold starts and retains only the marked variables on warm starts', () => {
  const p = compile(controller)
  p.setInput('Speed', 4)
  p.scan(0.01)
  p.restart!('warm')
  expect(p.watch).toMatchObject({ Count: 45, Speed: 1 })
  p.restart!()
  expect(p.watch).toMatchObject({ Count: 41, Speed: 1 })
})

it('publishes access aliases in the same watch plan and connects completed addresses to parts', () => {
  const p = compile(bank)
  const plan = p.watchPlan!()!
  p.setInput('%IX0.0', true)
  p.scan(0.01)
  const table = memoryTable(plan.layout, plan.memory.slice(0))
  expect(watchKeysOf(table)).toEqual(Object.keys(p.watch))
  expect(table.Count).toBe(42)
  expect(table.Seen).toBe(true)
  expect(table.Gain).toBe(2)
  const link = new LocalPlcLink(relay)
  expect(link.step({ '%IX0.0': true }, 0.01)).toEqual({ '%QX0.1': true })
})

it('publishes both listed leaves and unlisted ranges over the original typed memory', () => {
  for (const src of [aggregates, large]) {
    const p = compile(src)
    const plan = p.watchPlan!()!
    p.scan(0.01)
    const table = memoryTable(plan.layout, plan.memory.slice(0))
    expect(watchKeysOf(table)).toEqual(Object.keys(p.watch))
    if (src === large) {
      expect(table['ViewLog[599].count']).toBe(1)
      expect(table['InputLog[599].count']).toBe(1)
    } else {
      expect(table['Last.n']).toBe(42)
      expect(table['PublicRow[2].n']).toBe(42)
    }
  }
})

it('checks the complete shape and refuses to expose nested block state or pointers', () => {
  expect(() => compile(aggregates.replace('channels : Row READ_WRITE', 'channels : Channel READ_WRITE'))).toThrow(/has type Row/)
  expect(() => compile(aggregates.replace('ARRAY [0..1, -1..0] OF INT READ_WRITE', 'ARRAY [0..1, 0..1] OF INT READ_WRITE'))).toThrow(/has type ARRAY/)
  for (const type of ['TON', 'REF_TO INT']) {
    const src = `TYPE Bundle : STRUCT hidden : ${type}; END_STRUCT; END_TYPE
PROGRAM Worker VAR data : Bundle; END_VAR END_PROGRAM
CONFIGURATION Cell PROGRAM Line : Worker; VAR_ACCESS View : Line.data : Bundle; END_VAR END_CONFIGURATION`
    expect(() => compile(src)).toThrow(/VAR_ACCESS.*hidden/)
  }
})

it.each(['iec-text', 'plcopen-xml'] as const)('round trips the whole configuration through %s', (target) => {
  for (const source of [relay, controller, bank]) {
    expect(extractController(source)).toBeNull()
    const { content } = exportProgram(source, target)
    if (target === 'plcopen-xml') {
      expect(content).toContain('<configVars>')
      if (source !== relay) expect(content).toContain('direction="readOnly"')
      if (source !== controller) expect(content).toContain('address="%I*"')
    } else {
      expect(content).toContain('VAR_CONFIG')
      if (source !== controller) expect(content).toContain('AT %I*')
    }
    const back = target === 'iec-text' ? importIecText(content) : importPlcopenXml(content)
    expect(back.source).toContain('END_CONFIGURATION')
    expect(back.notes.join(' ')).not.toMatch(/incomplete|not part of the subset/)
    const p = compile(back.source)
    p.setInput('%IX0.0', true)
    p.scan(0.01)
    if (source !== relay) expect(p.get('Count')).toBe(42)
    if (source !== controller) expect(p.get('%QX0.1')).toBe(true)
  }
})

it('renames the declarations in configuration paths and structure initializers without changing aliases', () => {
  const renamed = renameTag(controller, { kind: 'pou', name: 'Worker' }, 'rate', 'ratePerTick').source!
  expect(renamed).toContain('Speed : Cpu.Line.ratePerTick : INT READ_WRITE')
  expect(renamed).toContain('CPU.Line.ratePerTick : INT := 1')
  expect(compile(renamed).get('Speed')).toBe(1)
  const withGain = renameTag(bank, { kind: 'pou', name: 'Counter' }, 'bias', 'factor').source!
  expect(withGain).toContain('Gain : Cpu.A.c.factor')
  expect(withGain).toContain('Counter := (factor := 2')
  expect(withGain).toContain('Cpu.B.c.factor : INT := 3')
  expect(compile(withGain).get('Gain')).toBe(2)
  expect(definitionAt(bank, bank.indexOf('bias : INT := 3'))).toBe(bank.indexOf('bias : INT;'))
  expect(definitionAt(bank, bank.indexOf('eye AT %IX0.0'))).toBe(bank.indexOf('eye AT %I*'))
  const changed = renameTag(aggregates, { kind: 'pou', name: 'Relay' }, 'channels', 'signals').source!
  expect(changed).toContain('PublicRow : CPU.Unit1.signals : Row')
  expect(changed).toContain('CPU.Unit1.signals[2].n : INT := 40')
  expect(compile(changed).get('Last.n')).toBe(40)
})

it('rejects malformed XML paths, directions and initializers before building a program', () => {
  const xml = toPlcopenXml(controller)
  expect(() => importPlcopenXml(xml.replace('CPU.Line.n', 'CPU.Line.n; END_VAR'))).toThrow(/configuration path/)
  expect(() => importPlcopenXml(xml.replace('readOnly', 'write'))).toThrow(/access direction/)
  expect(() => importPlcopenXml(xml.replace('value="41"', 'value="41; END_VAR"'))).toThrow(/invalid/)
})

it.each([
  [controller.replace('Count : CPU.Line.n', 'Count : CPU.Missing.n'), /unknown configuration path/],
  [controller.replace('Count : CPU.Line.n : INT', 'Count : CPU.Line.n : BOOL'), /has type INT/],
  [controller.replace('Speed :', 'count :'), /duplicate access name/],
  [controller.replace('CPU.Line.rate : INT := 1;', 'CPU.Line.N : INT := 1;'), /configured twice/],
  [controller.replace('INT := 41;', 'INT := 1 + 2;'), /must be a literal/],
  [controller.replace('CPU.Line.n : INT := 41;', 'CPU.Line.n AT %MW1 : INT;'), /incomplete AT/],
  [relay.replace('%IX0.0', '%QX0.0'), /does not match/],
  [relay.replace('%IX0.0', '%IW0'), /does not fit/],
  [relay.replace('%IX0.0', '%IX0.9'), /bit 9/],
  [bank.replace('Seen : Cpu.%IX0.0 : BOOL;', 'Seen : A.pair.eye : BOOL READ_WRITE;'), /read-only/],
  [bank.replace('A.words[2]', 'A.words[4]'), /array index/],
  [bank.replace('%QX0.3', '%QX0.1'), /already the address/],
] as const)('rejects invalid configuration paths and bindings %#', (source, error) => {
  expect(() => compile(source)).toThrow(error)
  expect(diagnostics(source).some((d) => error.test(d.message))).toBe(true)
})
