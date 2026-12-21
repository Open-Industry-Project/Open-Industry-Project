import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { configurationText } from './controller'
import { readDiagrams } from './diagrams'
import { machineSource, machineTags, mergeMachineSource } from './machineProgram'

const machine = `(* Transfer cell *)
PROGRAM Transfer
VAR_INPUT Eye : BOOL; END_VAR
VAR_OUTPUT Run : BOOL; END_VAR
VAR Gate : DelayGate; END_VAR
Gate(Seen := Eye);
Run := Gate.Enabled;
END_PROGRAM`
const helpers = `TYPE
  Count : INT;
  Readings : STRUCT N : Count; END_STRUCT;
END_TYPE

FUNCTION CanStart : BOOL
VAR_INPUT Total : Count; END_VAR
CanStart := Total > 0;
END_FUNCTION

FUNCTION_BLOCK DelayGate
VAR_INPUT Seen : BOOL; END_VAR
VAR_OUTPUT Enabled : BOOL; END_VAR
VAR State : Readings; END_VAR
IF Seen THEN State.N := State.N + 1; END_IF;
Enabled := canStart(State.N);
END_FUNCTION_BLOCK`
const line = 'VAR_OUTPUT LineRunning : BOOL; END_VAR\nLineRunning := TRUE;\n'

describe('a PROGRAM travelling with a machine', () => {
  it('offers array bases covering index zero and resolves aliases to an element type', () => {
    const types = new Map<string, string>()
    const tags = machineTags(`TYPE Bank : ARRAY[0..9999] OF BOOL; END_TYPE
PROGRAM Transfer
VAR CONSTANT N : INT := 16; END_VAR
VAR_INPUT Eyes : Bank; MissingZero : ARRAY[1..10000] OF BOOL; END_VAR
VAR_OUTPUT Levels : ARRAY[-1..99] OF REAL; END_VAR
VAR Buffer : ARRAY[0..N-1] OF DINT; Grid : ARRAY[0..3,0..1] OF INT; END_VAR
END_PROGRAM`, 'Transfer', types)
    expect(tags).toEqual([
      { name: 'Eyes', direction: 'input', length: 10_000 },
      { name: 'Levels', direction: 'output', length: 100 },
      { name: 'Buffer', direction: 'local', length: null },
    ])
    expect(Object.fromEntries(types)).toEqual({ Eyes: 'BOOL', Levels: 'REAL', Buffer: 'DINT' })
  })

  it('collects shared helpers once for several instances, and requires exactly their PROGRAMs', () => {
    const second = 'PROGRAM Second VAR Controller : DelayGate; END_VAR END_PROGRAM'
    const types = ['Transfer', 'Second', 'transfer']
    const portable = machineSource([helpers, machine, second, 'PROGRAM Unrelated END_PROGRAM', line].join('\n'), types)
    expect(portable.match(/FUNCTION_BLOCK DelayGate/g)).toHaveLength(1)
    expect(portable).toContain(second)
    expect(portable).not.toMatch(/Unrelated|LineRunning/)
    expect(mergeMachineSource(helpers, portable, types)).toBe([machine, second, helpers].join('\n\n'))
    expect(() => mergeMachineSource('', portable, ['Transfer'])).toThrow(/only its PROGRAM/)
  })

  it('keeps just the selected program and its transitive dependencies, including named types', () => {
    const source = `VAR_GLOBAL Seen : BOOL; END_VAR
${helpers.replace('Count : INT;', 'Count : INT; SpareType : REAL;')}
FUNCTION Unused : BOOL Unused := TRUE; END_FUNCTION
PROGRAM Other VAR x AT %QX0.1 : BOOL; END_VAR END_PROGRAM
${machine}
${line}`
    const portable = machineSource(source, 'transfer')
    expect(portable).toContain(machine)
    expect(portable).not.toMatch(/Unused|Other|SpareType|LineRunning|VAR_GLOBAL/)
    expect(compile(portable).outputs).toEqual(['Run'])
    expect(machineSource(portable, 'Transfer')).toBe(portable)
  })

  it('runs two copies on the same controller without sharing their state or changing line code', () => {
    const portable = machineSource(`${helpers}\n${machine}`, 'Transfer')
    const source = mergeMachineSource(line, portable, 'Transfer')
    expect(source.endsWith(line)).toBe(true)
    expect(mergeMachineSource(source, portable, 'Transfer')).toBe(source)
    const p = compile(source + '\n' + configurationText({
      tasks: [{ name: 'Tick', intervalMs: 10, priority: 0 }],
      programs: [{ name: 'Main', task: 'Tick' }, { name: 'A', type: 'Transfer', task: 'Tick' }, { name: 'B', type: 'Transfer', task: 'Tick' }],
    }))
    p.setInput('A.Eye', true)
    p.scan(0.01)
    p.setInput('A.Eye', false)
    p.scan(0.01)
    expect(p.watch).toMatchObject({ 'A.Run': true, 'B.Run': false, LineRunning: true })
  })

  it('keeps only bindable scalar declarations, including enums and aliases', () => {
    const source = `TYPE Mode : (Idle, Active); CurrentMode : Mode; Words : ARRAY[1..2] OF INT; END_TYPE
PROGRAM Cell
VAR_INPUT Start : BOOL; Code : STRING[8]; END_VAR
VAR_OUTPUT Phase : CurrentMode; END_VAR
VAR Counter : DINT; T : TON; Buffer : Words; Index64 : LINT; END_VAR
VAR CONSTANT MaxCount : INT := 3; END_VAR
END_PROGRAM`
    const portable = machineSource(source, 'Cell')
    expect(compile(portable).outputs).toEqual(['Phase'])
    expect(machineTags(portable, 'Cell')).toEqual([
      { name: 'Start', direction: 'input' },
      { name: 'Code', direction: 'input' },
      { name: 'Phase', direction: 'output' },
      { name: 'Counter', direction: 'local' },
    ])
  })

  it('carries helper types reached through arrays, struct fields and initial values', () => {
    const source = `TYPE
  Metadata : STRUCT Active : BOOL; END_STRUCT;
  Element : STRUCT Data : Metadata; END_STRUCT;
  Unrelated : BOOL;
END_TYPE
PROGRAM Cell
VAR Items : ARRAY [1..2] OF Element; END_VAR
VAR_OUTPUT Ready : BOOL; END_VAR
Ready := Items[1].Data.Active;
END_PROGRAM`
    const portable = machineSource(source, 'Cell')
    expect(portable).not.toContain('Unrelated')
    expect(compile(portable).outputs).toEqual(['Ready'])
  })

  it('preserves a ladder PROGRAM without exposing temporary variables as tags', () => {
    const source = `PROGRAM Cell
VAR_INPUT Eye : BOOL; END_VAR
VAR_OUTPUT Run : BOOL; END_VAR
LADDER
  (* A product at the entrance starts the belt. *)
  Infeed: |P Eye| (Run);
END_LADDER
END_PROGRAM`
    const portable = machineSource(source, 'Cell')
    expect(portable).toBe(source)
    expect(readDiagrams(portable).ladder[0]?.rungs[0]).toMatchObject({
      label: 'Infeed', comment: 'A product at the entrance starts the belt.',
    })
    expect(machineTags(portable, 'Cell').map((t) => t.name)).toEqual(['Eye', 'Run'])
    const p = compile(portable)
    p.setInput('Eye', true)
    p.scan(0.01)
    expect(p.get('Run')).toBe(true)
  })

  it('uses actual references, skipping words in comments, text, field names and shadowed globals', () => {
    const source = `VAR_GLOBAL Ready : BOOL; Total : INT; END_VAR
FUNCTION Spare : INT Spare := 1; END_FUNCTION
PROGRAM Cell
VAR Ready : BOOL; msg : STRING := 'Spare %QX0.0 Total'; END_VAR
(* Spare Total *)
Ready := TRUE;
END_PROGRAM`
    expect(machineSource(source, 'Cell')).toBe(source.slice(source.indexOf('PROGRAM Cell')))
  })

  it('reuses matching definitions and rejects conflicting names without replacing line code', () => {
    const portable = machineSource(`${helpers}\n${machine}`, 'Transfer')
    expect(mergeMachineSource(helpers, portable, 'Transfer')).toBe(`${machine}\n\n${helpers}`)
    const edited = helpers.replace('canStart(State.N)', 'canStart(2)')
    expect(() => mergeMachineSource(edited, portable, 'Transfer')).toThrow(/DelayGate/)
    expect(() => mergeMachineSource('PROGRAM TRANSFER END_PROGRAM', portable, 'Transfer')).toThrow(/Transfer/)
    expect(() => mergeMachineSource('TYPE COUNT : REAL; END_TYPE', portable, 'Transfer')).toThrow(/Count/)
    const cell = 'PROGRAM Cell VAR Limit : INT := INT#2; END_VAR END_PROGRAM'
    expect(mergeMachineSource(cell, '(* changed notes *) ' + cell, 'Cell')).toBe(cell)
    expect(() => mergeMachineSource(cell, cell.replace('INT#2', 'INT#-2'), 'Cell')).toThrow(/Cell/)
  })

  it('does not silently replace a standard timer or start using a destination global', () => {
    const timer = 'PROGRAM Cell VAR Delay : TON; END_VAR END_PROGRAM'
    const custom = 'FUNCTION_BLOCK TON END_FUNCTION_BLOCK'
    expect(() => mergeMachineSource(custom, timer, 'Cell')).toThrow(/TON/)
    expect(() => mergeMachineSource('VAR Wait : TON; END_VAR', custom + '\n' + timer, 'Cell')).toThrow(/TON/)
    expect(() => mergeMachineSource(line, 'PROGRAM Cell LineRunning := FALSE; END_PROGRAM', 'Cell')).toThrow(/LineRunning/)
  })

  it('rejects dependencies on global variables and direct addresses, including in helpers', () => {
    expect(() => machineSource('VAR_GLOBAL Go : BOOL; END_VAR PROGRAM Cell Go := TRUE; END_PROGRAM', 'Cell')).toThrow(/global.*Go/)
    expect(() => machineSource('PROGRAM Cell VAR_EXTERNAL Go : BOOL; END_VAR END_PROGRAM', 'Cell')).toThrow(/VAR_EXTERNAL/)
    expect(() => machineSource('PROGRAM Cell Go := TRUE; END_PROGRAM VAR Go : BOOL; END_VAR', 'Cell')).toThrow(/global.*Go/)
    expect(() => machineSource(helpers.replace('Enabled : BOOL;', 'Enabled AT %QX0.2 : BOOL;') + '\n' + machine, 'Transfer')).toThrow(/%QX0.2/)
    expect(() => machineSource(line, 'Absent')).toThrow(/Absent/)
  })

  it('rejects extra programs, globals, configuration or unneeded code in an imported file', () => {
    for (const extra of ['PROGRAM Other END_PROGRAM', 'VAR_GLOBAL Flag : BOOL; END_VAR', 'CONFIGURATION C PROGRAM P : Cell; END_CONFIGURATION', 'FUNCTION Spare : BOOL Spare := FALSE; END_FUNCTION', line]) {
      expect(() => mergeMachineSource('', 'PROGRAM Cell END_PROGRAM\n' + extra, 'Cell')).toThrow()
    }
  })
})
