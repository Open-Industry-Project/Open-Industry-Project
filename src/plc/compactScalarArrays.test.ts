import { expect, it } from 'vitest'
import { memoryTable, watchElementsUnder, watchKeysOf } from '../core/watchTable'
import { compatibleLayout, compile } from './compile'
import { FAULT, StFault } from './faults'
import { LocalPlcLink } from './link/plcLink'
import { portDeclarations } from './machineInterfaces'
import { surfaceOf } from './programSurface'

it('binds high cells by bare and qualified names and keeps Watch sparse', () => {
  const source = `PROGRAM Bank
    VAR_INPUT Seen : ARRAY[0..65536] OF BOOL; END_VAR
    VAR_OUTPUT Active : ARRAY[0..65536] OF BOOL; END_VAR
    VAR Totals : ARRAY[-3..65536] OF DINT; i : DINT; END_VAR
    i := 65536;
    Active[i] := NOT Seen[i];
    Totals[i] := Totals[i] + 1;
    Totals[-3] := Totals[i];
    END_PROGRAM
    CONFIGURATION Factory RESOURCE CPU ON PLC
      TASK Clock(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH Clock : Bank;
    END_RESOURCE END_CONFIGURATION`
  const prog = compile(source)
  const surface = surfaceOf(prog)
  expect(surface.arrayPorts).toMatchObject([
    { name: 'Line.Seen', alias: 'Seen', type: 'BOOL', lo: 0, hi: 65536, dir: 'in' },
    { name: 'Line.Active', alias: 'Active', type: 'BOOL', lo: 0, hi: 65536, dir: 'out' },
    { name: 'Line.Totals', alias: 'Totals', type: 'DINT', lo: -3, hi: 65536 },
  ])
  const link = new LocalPlcLink(prog, {
    inputs: ['Seen[65536]', 'Seen[65537]', 'Seen[-1]'],
    outputs: ['Line.Active[65536]', 'Active[65537]'],
  })
  expect(link.inputs).toEqual(['Seen[65536]'])
  expect(link.outputs).toEqual(['Line.Active[65536]'])
  expect(link.aliases.get('Seen[65536]')).toBe('Line.Seen[65536]')
  link.write({ 'Totals[65536]': 70 })
  expect(link.step({ 'Seen[65536]': true }, .01)['Line.Active[65536]']).toBe(false)
  expect(link.step({ 'Seen[65536]': false }, .01)['Line.Active[65536]']).toBe(true)
  const plan = link.watchPlan()!
  const watch = memoryTable(plan.layout, plan.memory)
  expect(watch['Line.Totals[-3]']).toBe(72)
  expect(watch['Line.Totals[65535]']).toBe(0)
  expect(watch['Line.Totals[65536]']).toBe(72)
  expect(watch['Line.Totals[65537]']).toBeUndefined()
  expect(watchKeysOf(watch)).toEqual(['Line.i'])
})

it('checks a dynamic subscript before reads and writes beyond the first 64 KiB', () => {
  const source = `VAR before : DINT := 13; A : ARRAY[-2..65536] OF DINT; after : DINT := 17;
    i, j, result : DINT; END_VAR
    A[i] := 37;
    result := A[j];`
  const prog = compile(source)
  const scan = (i: number, j: number) => {
    prog.setInput('i', i)
    prog.setInput('j', j)
    prog.scan(.01)
  }
  scan(65536, 65536)
  expect(prog.get('result')).toBe(37)
  expect(prog.hold!({ 'A[65536]': 45 }).has('A[65536]')).toBe(true)
  scan(65536, 65536)
  expect(prog.get('result')).toBe(45)
  prog.hold!({})
  for (const [i, j] of [[-3, 0], [65537, 0], [0, -3], [0, 65537]] as const) {
    prog.restart!()
    expect(prog.get('A[65536]')).toBe(0)
    try {
      scan(i, j)
      throw new Error('expected a subscript fault')
    } catch (e) {
      if (!(e instanceof StFault)) throw e
      expect(e.fault).toBe(FAULT.SUBSCRIPT)
      expect(e.pos.offset).toBe(source.indexOf(i ? 'A[i]' : 'A[j]'))
    }
    expect(prog.get('before')).toBe(13)
    expect(prog.get('after')).toBe(17)
  }
})

it('keeps the array declaration in the online layout signature', () => {
  const source = 'VAR cells : ARRAY[0..65536] OF DINT; END_VAR cells[1] := 42;'
  const prog = compile(source)
  const layout = prog.stateLayout!()!
  const compatible = (next: string) => compatibleLayout(prog, compile(next), layout)
  expect(compatible(source.replace('[1]', '[65536]'))).toBe(true)
  expect(compatible(source.replace('0..65536', '-1..65535'))).toBe(false)
  expect(compatible(source.replace('DINT', 'UDINT'))).toBe(false)
  expect(compatible(source.replaceAll('cells', 'other'))).toBe(false)
})

it('reports the actual expansion and memory limits before laying out oversized declarations', () => {
  expect(() => compile('VAR A : ARRAY[0..65536] OF INT := [65537(1)]; END_VAR')).toThrow(/32768/)
  expect(() => compile('VAR A : ARRAY[-2147483648..2147483647] OF BOOL; END_VAR')).toThrow(/64 MiB/)
})

it('copies between global and local banks and honors RETAIN on warm restart', () => {
  const prog = compile(`VAR_GLOBAL Shared : ARRAY[0..65536] OF DINT; END_VAR
    PROGRAM Panel
    VAR_EXTERNAL Shared : ARRAY[0..65536] OF DINT; END_VAR
    VAR RETAIN Saved : ARRAY[0..65536] OF DINT; END_VAR
    VAR LocalCopy : ARRAY[0..65536] OF DINT; i : DINT; Last : DINT; END_VAR
    i := 65536; Saved[i] := Saved[i] + 3; Shared := Saved; LocalCopy := Shared; Last := LocalCopy[i];
    END_PROGRAM`)
  const read = () => ['Saved[65536]', 'Shared[65536]', 'LocalCopy[65536]', 'Last'].map(k => prog.get(k))
  prog.scan(.01)
  const first = prog.captureArena!()!
  prog.scan(.01)
  expect(read()).toEqual([6, 6, 6, 6])
  prog.restart!('warm')
  expect(read()).toEqual([6, 0, 0, 0])
  prog.restoreArena!(first)
  prog.scan(.01)
  expect(read()).toEqual([6, 6, 6, 6])
  prog.restart!('cold')
  expect(read()).toEqual([0, 0, 0, 0])
})

it('copies initialized fields through compact regions and reapplies forces before the next statement', () => {
  const prog = compile(`VAR
    Seed : ARRAY[0..9999] OF DINT := [9999(7), 11];
    LeftBank, RightBank : ARRAY[0..9999] OF DINT;
    i : DINT := 9999; Observed : DINT;
  END_VAR
  LeftBank := Seed;
  RightBank := LeftBank;
  Seed := RightBank;
  Observed := Seed[i];`)
  const link = new LocalPlcLink(prog)
  expect(link.compactStorage).toBe(true)
  expect(prog.get('Seed[9999]')).toBe(11)
  expect(prog.hold!({ 'LeftBank[9999]': 42 }).has('LeftBank[9999]')).toBe(true)
  prog.scan(.01)
  expect(prog.get('RightBank[9998]')).toBe(7)
  expect(prog.get('RightBank[9999]')).toBe(42)
  expect(prog.get('Observed')).toBe(42)
  prog.hold!({})
  prog.restart!()
  prog.scan(.01)
  expect(prog.get('Observed')).toBe(11)
}, 30_000)

it('preserves a held cell across compatible edits and copies more than one page', () => {
  const source = `VAR_INPUT Seen : ARRAY[0..65536] OF BOOL; END_VAR
    VAR_OUTPUT Active : ARRAY[0..65536] OF BOOL; Observed : BOOL; END_VAR
    VAR ticks : DINT; END_VAR
    Active := Seen;
    Observed := Active[65536];
    ticks := ticks + 1;`
  const link = new LocalPlcLink(source, { inputs: ['Seen[65536]'], outputs: ['Active[65536]'] })
  link.setForces({ 'Active[65536]': true })
  expect(link.step({ 'Seen[65536]': false }, .01).Observed).toBe(true)
  const changed = link.prepareChange(source.replace('ticks + 1', 'ticks + 2'))!()!
  expect(changed.step({ 'Seen[65536]': false }, .01).Observed).toBe(true)
  const plan = changed.watchPlan()!
  expect(memoryTable(plan.layout, plan.memory).ticks).toBe(3)
  changed.setForces({})
  expect(changed.step({ 'Seen[65536]': false }, .01).Observed).toBe(false)
  expect(changed.step({ 'Seen[65536]': true }, .01).Observed).toBe(true)
})

it('charges executed copies across split bodies and clears the budget on faults and early RETURN', () => {
  // Keep the final assignment in a separate generated Wasm function.
  const source = `VAR src, dst : ARRAY[0..16383] OF DINT; n, i, padding, finished : DINT; END_VAR
    padding := 0; finished := 0;
    FOR i := 1 TO n DO
      src[16383] := i;
      dst := src;
    END_FOR;
    ${'padding := padding + 1;\n'.repeat(600)}
    src[16383] := 9999;
    dst := src;
    IF n = 1023 THEN RETURN; END_IF;
    finished := dst[16383];`
  const prog = compile(source)
  const guard = () => Array.from(prog.captureArena!()!.subarray(0, 8))
  const empty = Array(8).fill(0)
  prog.setInput('n', 1023)
  expect(prog.hold!({ 'dst[16383]': 33 }).has('dst[16383]')).toBe(true)
  for (let i = 0; i < 2; i++) {
    prog.scan(.01)
    expect(prog.get('dst[16383]')).toBe(33)
    expect(prog.get('finished')).toBe(0)
    expect(guard()).toEqual(empty)
  }
  prog.hold!({})
  for (const n of [1024, 1025]) {
    prog.setInput('n', n)
    try {
      prog.scan(.01)
      throw new Error('expected the copy watchdog')
    } catch (e) {
      if (!(e instanceof StFault)) throw e
      expect(e.fault).toBe(FAULT.WATCHDOG)
      expect(e.message).toContain('whole-array copies exceeded 64 MiB in one program invocation')
      expect(e.pos.offset).toBe(n === 1024 ? source.lastIndexOf('dst := src;') : source.indexOf('dst := src;'))
    }
    expect(prog.get('dst[16383]')).toBe(1024)
    expect(prog.get('src[16383]')).toBe(n === 1024 ? 9999 : 1025)
    expect(prog.get('padding')).toBe(n === 1024 ? 600 : 0)
    expect(prog.get('finished')).toBe(0)
    expect(guard()).toEqual(empty)
  }
  prog.setInput('n', 0)
  prog.scan(.01)
  expect(prog.get('finished')).toBe(9999)
  expect(guard()).toEqual(empty)
})

it('shares the copy budget between repeated nested block calls on global arrays', () => {
  const source = `VAR_GLOBAL Src, Dst : ARRAY[0..65535] OF BOOL; END_VAR
    FUNCTION_BLOCK Transfer
      VAR_EXTERNAL Src, Dst : ARRAY[0..65535] OF BOOL; END_VAR
      Dst := Src;
    END_FUNCTION_BLOCK
    FUNCTION_BLOCK Driver VAR op : Transfer; END_VAR op(); END_FUNCTION_BLOCK
    PROGRAM Main
      VAR_EXTERNAL Src : ARRAY[0..65535] OF BOOL; END_VAR
      VAR n, i, completed : DINT; run : Driver; END_VAR
      FOR i := 1 TO n DO
        Src[65535] := (i MOD 2) = 0;
        run();
        completed := i;
      END_FOR;
    END_PROGRAM`
  const prog = compile(source)
  prog.setInput('n', 1025)
  try {
    prog.scan(.01)
    throw new Error('expected the copy watchdog')
  } catch (e) {
    if (!(e instanceof StFault)) throw e
    expect(e.fault).toBe(FAULT.WATCHDOG)
    expect(e.pos.offset).toBe(source.indexOf('Dst := Src;'))
  }
  expect(prog.get('completed')).toBe(1024)
  expect(prog.get('Src[65535]')).toBe(false)
  expect(prog.get('Dst[65535]')).toBe(true)
  prog.setInput('n', 1)
  prog.scan(.01)
  expect(prog.get('Dst[65535]')).toBe(false)
})

it('resolves machine parameters and local links without a scene binding for either array', () => {
  const source = `VAR_INPUT Delta, Feedback : ARRAY[0..65536] OF DINT; END_VAR
    VAR_OUTPUT Sample : ARRAY[0..65536] OF DINT; Total : DINT; END_VAR
    Total := Feedback[65536] + Delta[65536];
    Sample[65536] := Total;`
  const links = [{ from: 'Sample[65536]', to: 'Feedback[65536]' }]
  const parameters = { 'Delta[65536]': 3 }
  const link = new LocalPlcLink(source, { inputs: [], outputs: [], parameters, links })
  expect(link.inputs).toHaveLength(0)
  expect(link.outputs).toEqual(['Total'])
  expect(link.step({}, .01).Total).toBe(3)
  expect(link.step({}, .01).Total).toBe(6)
  const plan = link.watchPlan()!
  const watch = memoryTable(plan.layout, plan.memory)
  expect(watch['Delta[65536]']).toBe(3)
  expect(watch['Feedback[65536]']).toBe(3)
  expect(watch['Sample[65536]']).toBe(6)
  expect(watch['Sample[65535]']).toBe(0)
})

it('keeps independent banks per configured instance and samples links before either program runs', () => {
  const source = `PROGRAM Cell
    VAR_INPUT Delta, Feedback : ARRAY[0..65536] OF DINT; END_VAR
    VAR_OUTPUT Sample : ARRAY[0..65536] OF DINT; Total : DINT; END_VAR
    Total := Feedback[65536] + Delta[65536];
    Sample[65536] := Total;
    END_PROGRAM
    CONFIGURATION Factory RESOURCE CPU ON PLC
      TASK Clock(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM A WITH Clock : Cell;
      PROGRAM B WITH Clock : Cell;
    END_RESOURCE END_CONFIGURATION`
  const links = [
    { from: 'A.Sample[65536]', to: 'B.Feedback[65536]' },
    { from: 'B.Sample[65536]', to: 'A.Feedback[65536]' },
  ]
  const parameters = { 'A.Delta[65536]': 3, 'B.Delta[65536]': 7 }
  const link = new LocalPlcLink(source, { inputs: [], outputs: [], parameters, links })
  expect(link.step({}, .01)).toMatchObject({ 'A.Total': 3, 'B.Total': 7 })
  expect(link.step({}, .01)).toMatchObject({ 'A.Total': 10, 'B.Total': 10 })
  expect(link.step({}, .01)).toMatchObject({ 'A.Total': 13, 'B.Total': 17 })
  const plan = link.watchPlan()!
  const watch = memoryTable(plan.layout, plan.memory)
  expect(watch['A.Sample[65536]']).toBe(13)
  expect(watch['B.Sample[65536]']).toBe(17)
  expect(watch['B.Sample[65535]']).toBe(0)
})

it('accepts only the declared decimal element names for ports, direct reads, writes, forces and Watch', () => {
  for (const hi of [31, 4095, 65536]) {
    const prog = compile(`VAR A : ARRAY[-1..${hi}] OF DINT; END_VAR A[${hi}] := 1;`)
    const invalid = ['', ' ', '+0', '00', '-0', '0x0', '0e0', ' 0 ', '0.0', '-01'].map(index => `A[${index}]`)
    const link = new LocalPlcLink(prog, { inputs: ['A[0]', 'A[-1]', ...invalid], outputs: [] })
    expect(link.inputs).toEqual(['A[0]', 'A[-1]'])
    prog.setInput('A[0]', 27)
    prog.setInput('A[-1]', 28)
    const plan = link.watchPlan()!
    const watch = memoryTable(plan.layout, plan.memory)
    for (const name of invalid) {
      expect(prog.get(name)).toBeUndefined()
      expect(prog.varInfo(name)).toBeUndefined()
      expect(watch[name]).toBeUndefined()
      expect(prog.hold!({ [name]: 71 }).size).toBe(0)
      prog.setInput(name, 72)
      prog.port(name).set(73)
    }
    expect(prog.get('A[0]')).toBe(27)
    expect(prog.get('A[-1]')).toBe(28)
  }
})

const raise = `FUNCTION_BLOCK Raise
  VAR_IN_OUT v : DINT; END_VAR
  VAR_OUTPUT prior : DINT; END_VAR
  prior := v;
  v := v + 10;
  END_FUNCTION_BLOCK`

it('keeps literal cells addressable through nested calls and aliased in-out arguments', () => {
  for (const hi of [31, 4095, 65536]) {
    const prog = compile(`FUNCTION Increment : DINT
      VAR_IN_OUT x, y : DINT; END_VAR
      x := x + 1; y := y + 2; Increment := x;
      END_FUNCTION
      FUNCTION Twice : DINT VAR_INPUT n : DINT; END_VAR Twice := n * 2; END_FUNCTION
      ${raise}
      PROGRAM Main
      VAR a : ARRAY[0..${hi}] OF DINT; f : Raise; result : DINT; END_VAR
      result := Twice(Increment(a[${hi}], a[${hi}]));
      f(v := a[${hi}], prior => a[1]);
      END_PROGRAM`)
    const high = `a[${hi}]`
    const scan = () => {
      prog.scan(.01)
      return [prog.get('result'), prog.get(high), prog.get('a[1]')]
    }
    expect(scan()).toEqual([6, 13, 3])
    expect(scan()).toEqual([32, 26, 16])
    expect(prog.hold!({ [high]: 10 }).has(high)).toBe(true)
    prog.applyHeld!()
    // Increment reads the forced value through both aliases before Twice runs.
    expect(scan()).toEqual([20, 10, 10])
  }
})

it('evaluates index functions at the read and copy-back points, stopping immediately on a bad index', () => {
  for (const hi of [31, 4095, 65536]) {
    const source = `VAR_GLOBAL Calls : DINT; END_VAR
      FUNCTION Pick : DINT
      VAR_INPUT n : DINT; END_VAR VAR_EXTERNAL Calls : DINT; END_VAR
      Calls := Calls + 1; Pick := n;
      END_FUNCTION
      ${raise}
      PROGRAM Main
      VAR a : ARRAY[0..${hi}] OF DINT; f : Raise; result : DINT; i : DINT := ${hi}; j : DINT := 1; END_VAR
      f(v := a[Pick(i)], prior => a[Pick(j)]);
      result := a[i];
      END_PROGRAM`
    const high = `a[${hi}]`
    const prog = compile(source)
    prog.setInput(high, 7)
    prog.scan(.01)
    expect([prog.get('Calls'), prog.get(high), prog.get('a[1]'), prog.get('result')]).toEqual([3, 17, 7, 17])
    for (const bad of ['i', 'j']) {
      prog.restart!()
      prog.setInput(high, 7)
      prog.setInput(bad, hi + 1)
      try {
        prog.scan(.01)
        throw new Error('expected a subscript fault')
      } catch (e) {
        if (!(e instanceof StFault)) throw e
        expect(e.fault).toBe(FAULT.SUBSCRIPT)
        expect(e.pos.offset).toBe(source.indexOf(`a[Pick(${bad})]`))
      }
      expect(prog.get('Calls')).toBe(bad === 'i' ? 1 : 3)
      expect(prog.get(high)).toBe(bad === 'i' ? 7 : 17)
      expect(prog.get('a[1]')).toBe(0)
      expect(prog.get('result')).toBe(0)
    }
  }
})

it('preserves nested defaults on otherwise unwired record arrays', () => {
  const prog = compile(`TYPE Cell : STRUCT Value : DINT := 71; END_STRUCT END_TYPE
    VAR a : ARRAY[0..4095] OF Cell; END_VAR`)
  expect(prog.get('a[4095].Value')).toBe(71)
  prog.setInput('a[4095].Value', 12)
  expect(prog.get('a[4095].Value')).toBe(12)
  prog.restart!()
  expect(prog.get('a[4095].Value')).toBe(71)
})

it('compares and subtracts the signed DINT minimum before indexing either layout', () => {
  for (const [lo, hi] of [[-2147483648, -2147483643], [-2147483648, -2147418112], [2147418111, 2147483647]] as const) {
    const prog = compile(`VAR A : ARRAY[${lo}..${hi}] OF DINT;
      i, sample : DINT; slot, delta : LINT; tooLow : BOOL; END_VAR
      slot := i;
      delta := slot - (${lo});
      tooLow := slot < ${lo};
      A[i] := 37;
      sample := A[i];`)
    for (const index of [lo, hi]) {
      prog.setInput('i', index)
      prog.scan(.01)
      expect(prog.get('tooLow')).toBe(false)
      expect(prog.get('delta')).toBe(index - lo)
      expect(prog.get('sample')).toBe(37)
      expect(prog.get(`A[${index}]`)).toBe(37)
    }
  }
})

const cell = 'TYPE Cell : STRUCT Ready : BOOL; Pressure : REAL; Count : DINT; END_STRUCT; END_TYPE'

it('binds compact record columns by a qualified path and a single-instance alias', () => {
  const source = `${cell}
    PROGRAM Panel VAR Cells : ARRAY[-3..9999] OF Cell; END_VAR END_PROGRAM
    CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#5ms, PRIORITY := 1);
    PROGRAM Station WITH T : Panel; END_RESOURCE END_CONFIGURATION`
  const inputs = Array.from({ length: 10003 }, (_, i) => `Cells[${i - 3}].Ready`)
  const outputs = Array.from({ length: 10003 }, (_, i) => `Station.Cells[${i - 3}].Count`)
  const link = new LocalPlcLink(source, {
    inputs: [...inputs, 'Station.Cells[9999].Pressure', 'Cells[10000].Ready', 'Cells[-4].Ready', 'Cells[0].Missing'],
    outputs,
  })
  expect(link.inputs).toHaveLength(10004)
  expect(link.outputs).toHaveLength(10003)
  expect(link.aliases.get('Cells[9999].Ready')).toBe('Station.Cells[9999].Ready')
  const result = link.step({ 'Cells[9999].Ready': true, 'Station.Cells[9999].Pressure': 4.25 }, 0.01)
  expect(result['Station.Cells[-3].Count']).toBe(0)
  const plan = link.watchPlan()!
  const watch = memoryTable(plan.layout, plan.memory)
  expect(watch['Station.Cells[9999].Ready']).toBe(true)
  expect(watch['Station.Cells[9999].Pressure']).toBe(4.25)
  expect(watch['Station.Cells[9998].Pressure']).toBe(0)
  expect(plan.layout.keys).toHaveLength(0)
}, 20_000)

it('binds flattened typed record fields to their actual arena cells', () => {
  const source = `${cell}
    VAR_INPUT Rows : ARRAY[1..10000] OF Cell; END_VAR
    VAR_OUTPUT Result : REAL; END_VAR
    IF Rows[10000].Ready THEN Result := Rows[10000].Pressure; END_IF;`
  const input = ['Rows[10000].Ready', 'Rows[10000].Pressure']
  const link = new LocalPlcLink(source, { inputs: input, outputs: ['Rows[0].Count', 'Rows[10000].Pressure'] })
  expect(link.inputs).toEqual(input)
  expect(link.outputs).toEqual(['Result'])
  expect(link.step({ 'Rows[10000].Ready': true, 'Rows[10000].Pressure': 12.5 }, 0.01).Result).toBe(12.5)
}, 20_000)

it('applies checked offsets after a nested array and preserves text capacities', () => {
  const source = `TYPE Drive : STRUCT OnBit : BOOL; Pressure : LREAL; END_STRUCT; END_TYPE
    TYPE Cell : STRUCT History : ARRAY[1..3] OF INT; Motor : Drive; LabelText : STRING[4]; END_STRUCT; END_TYPE
    VAR Cells : ARRAY[0..10000] OF Cell; END_VAR`
  const link = new LocalPlcLink(source, {
    inputs: ['Cells[10000].Motor.Pressure', 'Cells[9999].LabelText'], outputs: ['Cells[10000].LabelText'],
  })
  link.setForces({ 'Cells[0].History[1]': 42, 'Cells[10000].History[3].15': true })
  link.step({ 'Cells[10000].Motor.Pressure': 17.25, 'Cells[9999].LabelText': 'abcde' }, .01)
  const plan = link.watchPlan()!
  const watch = memoryTable(plan.layout, plan.memory)
  expect(watch['Cells[9999].LabelText']).toBe('abcd')
  expect(watch['Cells[10000].Motor.Pressure']).toBe(17.25)
  expect(watch['Cells[9999].Motor.Pressure']).toBe(0)
  expect(watch['Cells[0].History[1]']).toBe(42)
  expect(watch['Cells[10000].History[3]']).toBe(-32768)
  expect(watch['Cells[10000].History[2]']).toBe(0)
})

it('keeps dimensional groups and text widths on nested compact records', () => {
  const source = `TYPE Sample : STRUCT Active : BOOL; LabelText : WSTRING[3]; Code : USTRING[4]; Count : ULINT; END_STRUCT; END_TYPE
    TYPE Batch : STRUCT Flag : BOOL; Samples : ARRAY[-2147483648..-2147483647,-2..1] OF Sample; END_STRUCT; END_TYPE
    VAR Batches : ARRAY[-512..16] OF Batch; END_VAR`
  const link = new LocalPlcLink(source)
  link.write({
    'Batches[-512].Samples[-2147483648,-2].Active': true,
    'Batches[16].Samples[-2147483647,1].LabelText': 'abcd',
    'Batches[16].Samples[-2147483647,1].Code': 'a€b',
    'Batches[16].Samples[-2147483647,1].Count': '18446744073709551615',
  })
  const plan = link.watchPlan()!
  const watch = memoryTable(plan.layout, plan.memory)
  expect(watch['Batches[-512].Samples[-2147483648,-2].Active']).toBe(true)
  expect(watch['Batches[16].Samples[-2147483647,1].LabelText']).toBe('abc')
  expect(watch['Batches[16].Samples[-2147483647,1].Code']).toBe('a€')
  expect(watch['Batches[16].Samples[-2147483647,1].Count']).toBe('18446744073709551615')
  expect(watch['Batches[16].Samples[-2147483647,0].Count']).toBe(0)
  expect(watch['Batches[16].Samples[-2147483647][1].Count']).toBeUndefined()
  expect(watch['Batches[16].Samples[-2147483647,01].Count']).toBeUndefined()
  expect(plan.layout.keys).toHaveLength(0)
})

it('prebinds declared record fields for parameters and local machine links', () => {
  const source = `${cell}
    VAR_INPUT Rows : ARRAY[0..2] OF Cell; END_VAR
    VAR_OUTPUT Sensors : ARRAY[0..2] OF Cell; Result : REAL; END_VAR
    Sensors[1].Ready := TRUE;
    IF Rows[2].Ready THEN Result := Rows[2].Pressure; END_IF;`
  const links = [{ from: 'Sensors[1].Ready', to: 'Rows[2].Ready' }]
  const link = new LocalPlcLink(source, { inputs: [], outputs: [], links, parameters: { 'Rows[2].Pressure': 6.5 } })
  expect(link.step({}, .01).Result).toBe(0)
  expect(link.step({}, .01).Result).toBe(6.5)
  expect(() => link.bind({ inputs: [], outputs: [], links: [{ ...links[0]!, to: 'Rows[2].Pressure' }] })).toThrow(/same type/)
})

it('keeps nested record columns sparse across editor binding, copies, operator writes and restart', () => {
  const source = `TYPE Drive : STRUCT Ready : BOOL; Count : DINT; Pressure : LREAL; END_STRUCT; END_TYPE
    TYPE Cell : STRUCT Slot : SINT; Motor : Drive; Tail : UINT; END_STRUCT; END_TYPE
    PROGRAM Bank
      VAR_INPUT Rx : ARRAY[-1..65536] OF Cell; END_VAR
      VAR_OUTPUT Tx : ARRAY[-1..65536] OF Cell; END_VAR
      VAR RETAIN Saved : ARRAY[-1..65536] OF Cell; END_VAR
      VAR i : DINT; END_VAR
      i := 65536;
      Tx := Rx;
      Tx[i].Motor.Pressure := Rx[-1].Motor.Pressure + Saved[i].Motor.Pressure;
      Saved := Tx;
    END_PROGRAM
    CONFIGURATION Factory RESOURCE CPU ON PLC
      TASK Clock(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH Clock : Bank;
    END_RESOURCE END_CONFIGURATION`
  const program = compile(source)
  const surface = surfaceOf(program)
  expect(surface.arrayPorts).toHaveLength(3 * 5)
  expect(surface.arrayPorts).toContainEqual({
    name: 'Line.Rx', alias: 'Rx', suffix: '.Motor.Pressure', lo: -1, hi: 65536, type: 'LREAL', dir: 'in',
  })
  expect(Object.keys(surface.vars)).toEqual(['Line.i'])
  const lookup = portDeclarations(surface)
  expect(lookup('Line.Tx[65536].Motor.Count')).toEqual({ direction: 'output', type: 'DINT' })
  expect(lookup('Line.Rx[-1].Motor.Ready')).toEqual({ direction: 'input', type: 'BOOL' })
  expect(lookup('Line.Saved[-1].Motor.Count')).toBeNull()

  const values = {
    'Rx[-1].Motor.Pressure': 1.5, 'Line.Rx[65536].Slot': -7, 'Rx[65536].Motor.Ready': true,
    'Rx[65536].Motor.Count': -123456, 'Line.Rx[65536].Tail': 60001,
  }
  const link = new LocalPlcLink(program, {
    inputs: [...Object.keys(values), 'Rx[-2].Slot', 'Rx[65537].Tail', 'Rx[0].Motor', 'Rx[0].motor.Count'],
    outputs: ['Line.Tx[65536].Motor.Pressure', 'Tx[-1].Motor.Pressure'],
  })
  expect(link.compactStorage).toBe(true)
  expect(link.inputs).toEqual(Object.keys(values))
  expect(link.aliases.get('Rx[-1].Motor.Pressure')).toBe('Line.Rx[-1].Motor.Pressure')
  const plan = link.watchPlan()!
  const watch = memoryTable(plan.layout, plan.memory)
  expect(watchKeysOf(watch)).toEqual(['Line.i'])
  expect(plan.layout.ranges).toHaveLength(3)
  expect(watchElementsUnder(watch, 'Line.Rx', 2)).toEqual({
    keys: ['Line.Rx[-1].Slot', 'Line.Rx[-1].Motor.Ready'], more: 65538 * 5 - 2,
  })

  link.write({ 'saved[65536].motor.pressure': -2.25 })
  expect(link.step(values, .01)).toMatchObject({ 'Line.Tx[65536].Motor.Pressure': -.75, 'Tx[-1].Motor.Pressure': 1.5 })
  const saved = (suffix: string) => watch['Line.Saved[65536].' + suffix]
  expect(['Slot', 'Motor.Ready', 'Motor.Count', 'Motor.Pressure', 'Tail'].map(saved)).toEqual([-7, true, -123456, -.75, 60001])
  expect(watch['Line.Saved[65535].Tail']).toBe(0)
  expect(watch['Line.Saved[65537].Tail']).toBeUndefined()

  link.setForces({ 'Tx[65536].Motor.Pressure': 90.5 })
  link.step(values, .01)
  expect(saved('Motor.Pressure')).toBe(90.5)
  link.setForces({})
  program.restart!('warm')
  expect(watch['Line.Tx[65536].Motor.Pressure']).toBe(0)
  expect(saved('Motor.Pressure')).toBe(90.5)
  program.restart!('cold')
  expect(saved('Motor.Pressure')).toBe(0)
})
