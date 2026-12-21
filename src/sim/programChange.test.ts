import initContacts from './contactModule'
import { expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import { LocalPlcLink } from '../plc'
import { contactFactory, SimulationEngine } from './engine'
import { PlcGroup } from './plcGroup'
import { reproduce, resumeCheckpoint } from './reproduce'

const contacts = await initContacts()
const source = `PROGRAM Main
VAR_OUTPUT Count : DINT; Done : BOOL; END_VAR
VAR Delay : TON; END_VAR
Count := Count + 1;
Delay(IN := TRUE, PT := T#90ms);
Done := Delay.Q;
END_PROGRAM`
const changed = source.replace('+ 1', '+ 10')

it('preserves private block state on a body edit and refuses a changed private declaration', () => {
  const original = `FUNCTION_BLOCK Counter
VAR_OUTPUT Value : DINT; END_VAR
VAR Hidden : DINT; END_VAR
Hidden := Hidden + 1;
Value := Hidden;
END_FUNCTION_BLOCK
VAR C : Counter; END_VAR
VAR_OUTPUT Result : DINT; END_VAR
C();
Result := C.Value;`
  const link = new LocalPlcLink(original)
  expect(link.step({}, 0.01).Result).toBe(1)
  expect(link.prepareChange(original.replaceAll('Hidden', 'InternalCount'))).toBeNull()
  const next = link.prepareChange(original.replace('+ 1', '+ 15'))?.()
  expect(next?.step({}, 0.01).Result).toBe(16)
})

it('refuses mixed ladder and ST bodies, motion channels and multiple controllers', () => {
  const ladder = 'VAR Go, Out : BOOL; END_VAR Go := TRUE; LADDER |Go| (Out); END_LADDER'
  const motion = 'VAR AX : AXIS_REF; Pwr : MC_Power; END_VAR Pwr(Axis := AX, Enable := TRUE);'
  for (const code of [ladder, motion]) expect(new LocalPlcLink(code).prepareChange(code)).toBeNull()
  expect(new PlcGroup([{ controller: null, source }, { controller: 'Other', source }]).prepareChange(changed)).toBeNull()
})
const ladder = `PROGRAM Main
VAR_INPUT Eye, Other : BOOL; END_VAR
VAR_OUTPUT Pulse, Falling, Run : BOOL; END_VAR
LADDER
  [|P Eye|, |Other|] (Pulse);
  |Eye| (N Falling);
  |Eye| (Run);
END_LADDER
END_PROGRAM`

it('keeps contact and coil edge memory when another rung changes', () => {
  const link = new LocalPlcLink(ladder)
  const inputs = { Eye: true, Other: false }
  expect(link.step(inputs, 0.01)).toMatchObject({ Pulse: true, Falling: false, Run: true })
  const edited = ladder.replace('|Eye| (Run)', '(* Invert the run output *) |/Eye| (Run)')
  const next = link.prepareChange(edited)?.()
  expect(next?.step(inputs, 0.01)).toMatchObject({ Pulse: false, Falling: false, Run: false })
  expect(next?.step({ ...inputs, Eye: false }, 0.01)).toMatchObject({ Pulse: false, Falling: true, Run: true })
  expect(next?.step(inputs, 0.01)).toMatchObject({ Pulse: true, Falling: false, Run: false })
})

it('refuses a new edge owner or control path even with identical arena sizes', () => {
  const link = new LocalPlcLink(ladder)
  for (const candidate of [
    ladder.replace('P Eye', 'P Other'),
    ladder.replace('P Eye', 'N Eye'),
    ladder.replace('|Eye| (N', '|Other| (N'),
    ladder.replace('(N Falling)', '(P Falling)'),
    ladder.replace('  |Eye| (N Falling);\n  |Eye| (Run);', '  |Eye| (Run);\n  |Eye| (N Falling);'),
    ladder.replace('  |Eye| (Run);', ''),
  ]) expect(link.prepareChange(candidate)).toBeNull()
  const jump = ladder.replace('LADDER\n', 'LADDER\n  |Other| >>Done;\n').replace('|Eye| (Run)', 'Done: |Eye| (Run)')
  const branch = new LocalPlcLink(jump)
  expect(branch.prepareChange(jump.replace('|Other| >>', '|Eye| >>'))).toBeNull()
  expect(branch.prepareChange(jump.replace('Done: |Eye|', '|Eye|').replace('|Eye| (N', 'Done: |Eye| (N'))).toBeNull()
})

const start = () => {
  const engine = new SimulationEngine(contacts, { version: SCENE_VERSION, parts: [] }, { hz: 120, recordInputs: true })
  engine.input({ type: 'runProgram', runs: [{ controller: null, periodSec: 0.01, source }] })
  for (let i = 0; i < 4; i++) engine.step()
  return engine
}

it('warm downloads keep retained values, active forces and a replayable input', () => {
  const original = `VAR RETAIN total : DINT := 7; END_VAR
    VAR scratch : DINT := 1; held : BOOL; END_VAR
    total := total + 1; scratch := scratch + 2; held := FALSE;`
  const edit = original.replace('+ 1;', '+ 10;')
  const engine = new SimulationEngine(contacts, { version: SCENE_VERSION, parts: [] }, { hz: 120, recordInputs: true })
  try {
    engine.input({ type: 'runProgram', runs: [{ controller: null, periodSec: 0.01, source: original }] })
    engine.input({ type: 'setForces', forces: { held: true } })
    for (let i = 0; i < 4; i++) engine.step()
    // The third scan is pending. It must complete on the old body before the transfer.
    expect(engine.controller!.snapshot().watch).toMatchObject({ total: 9, scratch: 5, held: true })
    expect(engine.applyProgram(edit.replace('DINT', 'UDINT'), true)).toBe(false)
    expect(engine.applyProgram(edit, true)).toBe(true)
    expect(engine.controller!.snapshot()).toMatchObject({ scansRun: 0, watch: { total: 10, scratch: 1, held: true } })
    engine.step()
    expect(engine.controller!.snapshot().scansRun).toBe(0)
    engine.step()
    engine.scan()
    expect(engine.controller!.snapshot().watch).toMatchObject({ total: 20, scratch: 3, held: true })
    for (let i = 6; i < 120; i++) engine.step()
    expect(reproduce(contactFactory(contacts), engine.readRun()!)).toMatchObject({ mismatch: null, checked: 1 })
  } finally {
    engine.dispose()
  }
})

it('preserves timer state, held forces, images and fractional scan time across a recorded edit', () => {
  const engine = start()
  try {
    engine.input({ type: 'setForces', forces: { Done: false } })
    expect(engine.controller!.snapshot().outputs.Count).toBe(3)
    expect(engine.applyProgram(changed)).toBe(true)
    expect(engine.controller!.snapshot().outputs.Count).toBe(3)
    const copy = resumeCheckpoint(contacts, engine.checkpoint())
    try {
      for (const run of [engine, copy]) {
        for (let i = 0; i < 9; i++) run.step()
        expect(run.controller!.snapshot()).toMatchObject({ outputs: { Count: 73, Done: false }, scansRun: 10 })
        run.input({ type: 'setForces', forces: {} })
        // At scan 11 a timer restarted by the edit would still be below 90 ms.
        run.step()
        run.step()
        expect(run.controller!.snapshot()).toMatchObject({ outputs: { Done: true }, scansRun: 11 })
        for (let i = 0; i < 108; i++) run.step()
      }
      expect(copy.controller!.stateHash()).toBe(engine.controller!.stateHash())
    } finally {
      copy.dispose()
    }
    expect(reproduce(contactFactory(contacts), engine.readRun()!)).toMatchObject({ mismatch: null, checked: 1 })
    engine.input({ type: 'runProgram', runs: [{ controller: null, source: changed }] })
    expect(engine.controller!.snapshot()).toMatchObject({ scansRun: 0, watch: { Count: 0, Done: false } })
  } finally {
    engine.dispose()
  }
})

it('refuses invalid code, renames and same-size type or initial value changes without advancing the pending scan', () => {
  const engine = start()
  try {
    const before = engine.controller!.snapshot()
    for (const candidate of ['bad := ;', source.replaceAll('Count', 'Total'), source.replace('DINT', 'UDINT'), source.replace('DINT', 'DINT := 10')]) {
      expect(engine.applyProgram(candidate)).toBe(false)
      expect(engine.controller!.snapshot()).toEqual(before)
    }
    engine.step()
    expect(engine.controller!.snapshot().outputs.Count).toBe(3)
    expect(engine.readRun()!.inputs).toHaveLength(1)
  } finally {
    engine.dispose()
  }
})
