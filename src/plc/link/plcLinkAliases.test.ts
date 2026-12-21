// A link's bare-name aliases, built on demand (plcLink.ts Aliases): every answer must be the one the whole table
// gives (soleInstanceAliases), and a read that binding makes must not build that table.
import { describe, expect, it } from 'vitest'
import { compile } from '../compile'
import { surfaceOf } from '../programSurface'
import { Aliases, aliasesOfProgram, boundNames, declaredAliases, LocalPlcLink, soleInstanceAliases, valueKinds } from './plcLink'

const CONFIG = (programs: string): string => `
CONFIGURATION C
  TASK T(INTERVAL := T#10ms, PRIORITY := 0);
${programs}
END_CONFIGURATION
`
// one instance, with every kind of variable an alias can lead to, and globals that take some of the bare names
const SOLE = `
TYPE Zone : STRUCT
  Run : BOOL;
  Count : DINT;
END_STRUCT; END_TYPE

VAR_GLOBAL
  RUN : BOOL;            (* takes the bare name of Line.Run, in another case *)
  Label : STRING;        (* a global no part can wire still takes its name *)
  Limit : INT := 7;
  Shared : Zone;
END_VAR

PROGRAM Sorter
VAR_INPUT Eye : BOOL; END_VAR
VAR_OUTPUT Motor : BOOL; END_VAR
VAR
  Run : BOOL;
  Label : INT;
  Count : DINT;
  Name : STRING;
  Speed : REAL;
  Dwell : TON;
  Zones : ARRAY[0..3] OF Zone;
  One : Zone;
END_VAR
Dwell(IN := Eye, PT := T#1s);
Motor := Dwell.Q AND Run;
Count := Count + 1;
END_PROGRAM
${CONFIG('  PROGRAM Line WITH T : Sorter;')}`

const TWO = SOLE.replace('  PROGRAM Line WITH T : Sorter;', '  PROGRAM Line WITH T : Sorter;\n  PROGRAM Line2 WITH T : Sorter;')

/** a line of `n` stations in one instance: what a large program's table looks like */
function large(n: number): string {
  const decls: string[] = []
  const body: string[] = []
  for (let s = 0; s < n; s++) {
    decls.push(`  Eye${s}, Run${s} : BOOL;`, `  Z${s} : ARRAY[0..9] OF Zone;`, `  T${s} : TON;`)
    body.push(`T${s}(IN := Eye${s}, PT := T#1s);`, `Run${s} := T${s}.Q;`)
  }
  return `TYPE Zone : STRUCT Run : BOOL; Count : DINT; END_STRUCT; END_TYPE
PROGRAM Main
VAR
${decls.join('\n')}
END_VAR
${body.join('\n')}
END_PROGRAM
${CONFIG('  PROGRAM Main WITH T : Main;')}`
}

const PROGRAMS: [string, string][] = [
  ['one instance beside globals', SOLE],
  ['two instances', TWO],
  ['a large line', large(40)],
]
/** names that are no alias, of each kind a reader may ask about */
const NOT_ALIASES = ['Nothing', 'nothing.Q', 'Line.Run', 'RUN', 'Limit', 'Shared.Run', 'Zones[99].Run', 'Dwell.Nothing', '', '0', 'Zones', 'One']

describe('bare-name aliases built on demand', () => {
  it('checks wide block pins even when a pin has no public declaration', () => {
    const link = new LocalPlcLink('VAR Counter : CTU_LINT; END_VAR')
    const read = link.tagReader(['Counter.CV'], 'watch')!
    link.force('counter.cv', '9007199254740993')
    expect(() => link.force('Counter.CV', 3.5)).toThrow(RangeError)
    expect(() => link.setForces({ 'Counter.PV': 2 ** 53 })).toThrow(RangeError)
    expect(read()).toEqual(['9007199254740993'])
  })

  it('resolves overlapping operator array names against the global cell first', () => {
    const source = `VAR_GLOBAL TICKETS : ARRAY[1..800] OF DINT; END_VAR
      PROGRAM Reader VAR Tickets : ARRAY[-2..9999] OF LINT; END_VAR END_PROGRAM
      ${CONFIG('  PROGRAM Station WITH T : Reader;')}`
    const link = new LocalPlcLink(source)
    const read = link.tagReader(['TICKETS[600]', 'Station.Tickets[600]', 'Station.Tickets[9999]'], 'watch')!
    expect(link.operatorInfo('tickets[600]')?.type).toBe('DINT')
    expect(link.operatorInfo('tickets[9999]')?.type).toBe('LINT')
    link.write({ 'tickets[600]': 123, 'tickets[9999]': '9007199254740993' })
    expect(read()).toEqual([123, 0, '9007199254740993'])
  })

  it('resolves operator writes and holds on unlisted wide elements without widening scene aliases', () => {
    const src = `PROGRAM Reader
VAR Tickets : ARRAY[-2..9999] OF LINT; Seen : LINT; END_VAR
Tickets[9999] := 0;
Seen := Tickets[9999];
END_PROGRAM
${CONFIG('  PROGRAM Station WITH T : Reader;')}`
    const link = new LocalPlcLink(src)
    const read = link.tagReader(['Station.Tickets[9999]', 'Seen'], 'watch')!
    const exact = '9007199254740993'
    link.write({ 'tickets[9999]': exact })
    expect(read()[0]).toBe(exact)
    expect(link.aliases.get('tickets[9999]')).toBeUndefined()
    expect(link.operatorInfo('TICKETS[9999]')?.type).toBe('LINT')
    expect(link.operatorInfo('TICKETS[9999].63')?.type).toBe('BOOL')
    expect(link.operatorInfo('TICKETS[9999].64')).toBeUndefined()
    link.force('Tickets[9999].63', true)
    expect(read()[0]).toBe('-9214364837600034815')
    link.setForces({ 'TICKETS[9999]': exact })
    for (const invalid of [3.5, 2 ** 53, '1.0', '9223372036854775808']) {
      expect(() => link.write({ Seen: 7, 'Tickets[9999]': invalid })).toThrow(RangeError)
      expect(() => link.force('tickets[9999]', invalid)).toThrow(RangeError)
      expect(() => link.setForces({ 'tickets[9999]': invalid })).toThrow(RangeError)
    }
    expect(read()[1]).toBe(0)
    link.step({}, 0.01)
    expect(read()).toEqual([exact, exact])
    link.setForces({})
    link.step({}, 0.01)
    expect(read()).toEqual([0, 0])
  })

  it('preflights exact subranges by alias and keeps them across compatible edits', () => {
    const source = `TYPE Ticket : ULINT (18446744073709551614..18446744073709551615); END_TYPE
      PROGRAM Reader VAR Serial : Ticket; Marker : DINT; END_VAR
      Marker := Marker + 1; END_PROGRAM
      ${CONFIG('  PROGRAM Station WITH T : Reader;')}`
    const link = new LocalPlcLink(source)
    const exact = '18446744073709551615'
    const outside = '18446744073709551613'
    link.setForces({ Serial: exact })
    expect(() => link.write({ Marker: 7, serial: outside })).toThrow(/outside Ticket/)
    expect(() => link.force('Station.Serial', outside)).toThrow(/outside Ticket/)
    expect(() => link.setForces({ 'Station.Serial': outside })).toThrow(/outside Ticket/)
    expect(link.prepareChange(source.replace(exact, '18446744073709551614'))).toBeNull()
    const next = link.prepareChange(source.replace('+ 1', '+ 2'))!()!
    next.step({}, 0.01)
    expect(next.tagReader(['Marker', 'Serial'], 'watch')!()).toEqual([2, exact])
    expect(() => next.write({ 'Station.Serial': outside })).toThrow(/outside Ticket/)
  })

  it('validates a located subrange by address before committing the batch', () => {
    const link = new LocalPlcLink('TYPE Pct : INT (0..100); END_TYPE VAR Marker : DINT; Level AT %QW2 : Pct; END_VAR')
    link.write({ Level: 70 })
    expect(() => link.write({ Marker: 1, '%QW2': 101 })).toThrow(/outside Pct/)
    expect(() => link.setForces({ '%QW2': -1 })).toThrow(/outside Pct/)
    expect(link.tagReader(['Marker', 'Level'], 'watch')!()).toEqual([0, 70])
  })

  it('checks a force on a function block input with a declared subrange', () => {
    const link = new LocalPlcLink(`TYPE Pct : INT (0..100); END_TYPE
      FUNCTION_BLOCK Gauge VAR_INPUT Level : Pct; END_VAR VAR_OUTPUT Reading : INT; END_VAR
      Reading := Level; END_FUNCTION_BLOCK
      VAR Sensor : Gauge; END_VAR Sensor(Level := 2);`)
    link.setForces({ 'Sensor.Level': 75 })
    expect(() => link.force('Sensor.Level', 101)).toThrow(/outside Pct/)
    expect(() => link.setForces({ 'Sensor.Level': -1 })).toThrow(/outside Pct/)
    link.step({}, 0.01)
    expect(link.watch['Sensor.Reading']).toBe(75)
  })

  it.each(PROGRAMS)('%s: every alias is the one the whole table has', (_name, src) => {
    const program = compile(src)
    const whole = soleInstanceAliases(program)
    for (const [bare, variable] of whole) expect(aliasesOfProgram(program).get(bare), bare).toBe(variable)
    for (const name of NOT_ALIASES) expect(aliasesOfProgram(program).get(name), name).toBe(whole.get(name))
    const lazy = aliasesOfProgram(program)
    expect([...lazy]).toEqual([...whole])
    expect(lazy.size).toBe(whole.size)
    expect([...lazy.keys()]).toEqual([...whole.keys()])
    expect(lazy.has('Nothing')).toBe(false)
  })

  it.each(PROGRAMS)('%s: the names a scene binds by have the aliases the whole table gives them', (_name, src) => {
    const program = compile(src)
    const whole = soleInstanceAliases(program)
    const listed = new Set([...program.inputs, ...program.outputs, ...program.bindable])
    const lazy = aliasesOfProgram(program)
    expect([...declaredAliases(lazy)]).toEqual([...whole].filter(([, variable]) => listed.has(variable)))
    // and so a scene binds exactly as it did
    const wired = { inputs: ['Run', 'Eye', 'Nothing'], outputs: ['Speed', 'Count', 'Line.Motor'] }
    expect(boundNames(program, lazy, wired)).toEqual(boundNames(program, whole, wired))
    expect(surfaceOf(program).aliases).toEqual([...whole].filter(([, variable]) => listed.has(variable)))
  })

  it('binding, and a name the instance has no variable for, do not build the whole table', () => {
    const program = compile(SOLE)
    const lazy = aliasesOfProgram(program)
    expect(lazy).toBeInstanceOf(Aliases)
    const table = lazy as Aliases
    expect(table.get('Eye')).toBe('Line.Eye')
    expect(table.get('Motor')).toBe('Line.Motor')
    expect(table.get('Speed')).toBe('Line.Speed')
    expect(table.get('Run')).toBeUndefined() // the global RUN has the name
    expect(table.get('Nothing')).toBeUndefined()
    expect(table.get('nothing.Q')).toBeUndefined()
    expect(table.get('Line.Run')).toBeUndefined()
    new LocalPlcLink(program, { inputs: ['Eye'], outputs: ['Speed'] })
    surfaceOf(program)
    expect(table.built).toBe(false)
    // a path inside a variable is not a name a scene binds by: the table is built for it, once
    expect(table.get('Dwell.Q')).toBe('Line.Dwell.Q')
    expect(table.get('Zones[2].Count')).toBe('Line.Zones[2].Count')
    expect(table.built).toBe(true)
  })

  it('a link answers by bare name as it did', () => {
    const program = compile(SOLE)
    const link = new LocalPlcLink(program, { inputs: ['Eye'], outputs: ['Speed'] })
    link.write({ Eye: true, Count: 5 })
    link.step({}, 0.01)
    expect(link.watch['Line.Count']).toBe(6)
    expect(link.tagView['Count']).toBe(6)
    expect(link.tagView['Dwell.Q']).toBe(link.watch['Line.Dwell.Q'])
    expect('Dwell.Q' in link.tagView).toBe(true)
    expect(link.varInfo('Speed')?.type).toBe('REAL')
    expect(link.inputs).toContain('Eye')
    expect(link.bindable).toContain('Speed')
  })

  it.each(PROGRAMS)('%s: a reader of some names answers as the whole tag view does, scan after scan', (_name, src) => {
    const link = new LocalPlcLink(compile(src))
    // every name the view holds, and names it does not: no variable, a qualified name that is none, an index out of range
    const names = [...Object.keys(link.tagView), ...NOT_ALIASES, 'Line.Nothing']
    const read = link.tagReader(names)
    expect(read).not.toBeNull()
    if (!read) return
    for (let scan = 0; scan < 3; scan++) {
      const view = link.tagView
      expect(read()).toEqual(names.map((n) => (Object.hasOwn(view, n) ? view[n] : undefined)))
      link.step({}, 0.01)
    }
  })
})

describe('the kind of value a tag holds, from its declaration', () => {
  it.each(PROGRAMS)('%s: is what the value table shows, for every name and spelling', (_name, src) => {
    const link = new LocalPlcLink(compile(src))
    const table = link.watch
    const asked = [...link.inputs, ...link.outputs, ...link.bindable, ...Object.keys(table).slice(0, 400), ...NOT_ALIASES, 'eye', 'MOTOR', 'Line.Dwell.Q', 'Dwell.Q', 'Zones[1].Count', 'Name', 'Label']
    const kindOf = valueKinds(link)
    for (const tag of asked) {
      const v = table[link.aliases.get(tag) ?? tag]
      expect(kindOf(tag), tag).toBe(v === undefined ? undefined : typeof v)
    }
  })

  it('answers a declared name without building the table', () => {
    const program = compile(SOLE)
    let reads = 0
    const link = new LocalPlcLink(program)
    const counted = { aliases: link.aliases, declaredKind: (n: string) => link.declaredKind(n), get watch() {
      reads++
      return link.watch
    } }
    const kindOf = valueKinds(counted)
    expect(kindOf('Eye')).toBe('boolean')
    expect(kindOf('Speed')).toBe('number')
    expect(kindOf('Line.Count')).toBe('number')
    expect(reads).toBe(0)
    expect(kindOf('Name')).toBe('string')
    expect(reads).toBe(0)
    expect(kindOf('Dwell.Q')).toBe('boolean')
    expect(kindOf('Nothing')).toBeUndefined()
    expect(reads).toBe(1)
  })
})
