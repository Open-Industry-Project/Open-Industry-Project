import { contactFactory } from './engine'
import { describe, expect, it } from 'vitest'
import { InterventionLog } from '../core/flow/interventions'
import { MACHINE_PLC_ACTIONS } from '../core/machinePlc'
import { validateTestSpec } from '../core/project/projectTest'
import initContacts from './contactModule'
import { PlcGroup } from './plcGroup'
import { validatePlcActions } from './projectTestActions'
import { replayResult, retestInputs } from './retest'
import { interventionNote } from './runInputs'
import { inputPage, RunRecorder, type RunLog } from './runLog'
import { runStimuli } from './runStimuli'
import { SimWorld } from './world'

const source = 'PROGRAM Main VAR Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'
const runs = [{ controller: null, source, periodSec: 0.01 }]
const scene = { version: 4 as const, parts: [] }
const base: RunLog = {
  physics: 'rust',
  hz: 60, scene, checks: [], end: 60, finalWorld: 0,
  inputs: [{ step: 0, input: { type: 'runProgram', runs } }],
}

it('pages in step order without program source, packages or large PLC images', () => {
  const log: RunLog = { ...base, inputs: [...base.inputs,
    { step: 1, input: { type: 'setTags', tags: { label: 'a'.repeat(5000) } } },
    ...Array.from({ length: 101 }, (_, i) => ({ step: 2, input: { type: 'forceTag' as const, name: 'Count', value: i } })),
  ] }
  const page = inputPage(log, 0)
  expect(JSON.stringify(page)).not.toContain(source)
  expect(page.inputs[1]).toMatchObject({ detailsOmitted: true })
  expect(page.nextOffset).toBe(100)
  expect(inputPage(log, 100).inputs).toHaveLength(3)
})

it('keeps external writes and skips unstable targets and later program edits', () => {
  const log: RunLog = { ...base, inputs: [...base.inputs,
    { step: 5, input: { type: 'grabBody', bodyId: 41 } },
    { step: 5, input: { type: 'writePlcVars', values: { Count: 3 } } },
    { step: 5, input: { type: 'runProgram', runs } },
    { step: 5, input: { type: 'forceTag', name: 'removed', value: true } },
    { step: 6, input: { type: 'freezeBody', partId: 'missing', frozen: true } },
  ] }
  const changed = retestInputs(log, { source, scanMs: 10 })
  expect(changed.inputs.map(i => i.input.type)).toEqual(['runProgram', 'writePlcVars'])
  expect(changed.skipped.map(i => i.index)).toEqual([1, 3, 4, 5])
  expect(log.inputs).toHaveLength(6)
})

it('keeps exact writes and holds to wide array cells when retesting a fresh controller', () => {
  const source = 'VAR Words : ARRAY[0..65536] OF ULINT; Total : LINT; END_VAR'
  const value = '18446744073709551615'
  const log: RunLog = { ...base, inputs: [
    { step: 0, input: { type: 'runProgram', runs: [{ controller: null, source, periodSec: 0.01 }] } },
    { step: 1, input: { type: 'writePlcVars', values: { 'Words[65536]': value, Total: '-9223372036854775808' } } },
    { step: 2, input: { type: 'setForces', forces: { 'Words[65536]': value } } },
    { step: 3, input: { type: 'forceTag', name: 'Total', value: -1 } },
  ] }
  const result = retestInputs(log, { source, scanMs: 10 })
  expect(result.skippedCount).toBe(0)
  expect(result.inputs.slice(1)).toEqual(log.inputs.slice(1))
  const signed = retestInputs(log, { source: source.replace('ULINT', 'LINT'), scanMs: 10 })
  expect(signed.skipped.map(s => s.index)).toEqual([1, 2])
  expect(signed.inputs[1]!.input).toEqual({ type: 'writePlcVars', values: { Total: '-9223372036854775808' } })
  expect(signed.inputs[2]!.input).toEqual({ type: 'setForces', forces: {} })
})

it('keeps exact nanosecond writes and holds that fit the time type on retest', () => {
  const source = `VAR
    Spans : ARRAY[-2..9999] OF LTIME; CalendarDay : LDATE; ClockOfDay : LTOD; Instant : LDT;
  END_VAR`
  const values = {
    'Spans[9999]': '-9223372036854775808', CalendarDay: '1709164800000000000',
    ClockOfDay: '86399999999999', Instant: '+1709164800000000001',
  }
  const log: RunLog = { ...base, inputs: [
    { step: 0, input: { type: 'runProgram', runs: [{ controller: null, source, periodSec: 0.01 }] } },
    { step: 1, input: { type: 'writePlcVars', values } },
    { step: 2, input: { type: 'setForces', forces: values } },
    { step: 3, input: { type: 'forceTag', name: 'Instant', value: values.Instant } },
    { step: 4, input: { type: 'writePlcVars', values: {
      'Spans[-2]': -1, 'Spans[0]': 2 ** 53, 'Spans[1]': true, 'Spans[2]': '1.5', 'Spans[3]': '9223372036854775808',
      CalendarDay: '1709164800000000001', ClockOfDay: 86_400_000_000_000, Instant: -1,
    } } },
    { step: 5, input: { type: 'setForces', forces: { ClockOfDay: -1 } } },
    { step: 6, input: { type: 'forceTag', name: 'CalendarDay', value: 1 } },
  ] }
  const result = retestInputs(log, { source, scanMs: 10 })
  expect(result.skipped.map(s => s.step)).toEqual([4, 5, 6])
  expect(result.inputs.slice(1)).toEqual([
    ...log.inputs.slice(1, 4),
    { step: 4, input: { type: 'writePlcVars', values: { 'Spans[-2]': -1 } } },
    { step: 5, input: { type: 'setForces', forces: {} } },
  ])
})

it('matches bare operator names to the sole program instance independently of wiring spelling', () => {
  const source = 'PROGRAM Cell VAR Counts : ARRAY[0..65536] OF DINT; UniqueId : ULINT; END_VAR END_PROGRAM'
  const log: RunLog = { ...base, inputs: [
    { step: 0, input: { type: 'runProgram', runs: [{ controller: null, source, periodSec: 0.01 }] } },
    { step: 1, input: { type: 'writePlcVars', values: { 'counts[65536]': 2, uniqueid: '18446744073709551615' } } },
  ] }
  const result = retestInputs(log, { source, scanMs: 10 })
  expect(result.skipped).toEqual([])
  expect(result.inputs[1]).toEqual(log.inputs[1])
})

it('refuses to retest a divergent baseline and reports changes through the end', async () => {
  const contacts = await initContacts()
  const world = new SimWorld(contacts, scene, { hz: 60 })
  const recorder = new RunRecorder(scene, 60)
  const plc = new PlcGroup(runs)
  recorder.input(world, { type: 'runProgram', runs })
  for (let i = 0; i < 120; i++) {
    plc.beforeStep(world, 1 / 60)
    world.step()
    if (recorder.due(world.stepCount)) recorder.checkpoint(world, plc.stateHash())
  }
  const log = recorder.read(world)
  world.dispose()
  const next = { source: source.replace('+ 1', '+ 2'), scanMs: 10 }
  expect(replayResult(contactFactory(contacts), log, next)).toMatchObject({
    verified: true, checked: 2, programChanged: true, retest: { firstPlcDifference: 60, counts: {} },
  })
  expect(replayResult(contactFactory(contacts), { ...log, finalWorld: log.finalWorld ^ 1 }, next)).not.toHaveProperty('retest')
})

describe('runStimuli', () => {
  const stimuliLog: RunLog = {
    physics: 'rust',
    scene: { version: 4, parts: [] }, hz: 100, checks: [], end: 200, finalWorld: 0,
    inputs: [
      { step: 0, input: { type: 'runProgram', runs: [] } },
      { step: 3, input: { type: 'forceTag', name: 'Start', value: true } },
      { step: 3, input: { type: 'setForces', forces: {} } },
      { step: 4, input: { type: 'grabBody', bodyId: 27 } },
      { step: 4, input: { type: 'freezeBody', partId: 'transient', frozen: true } },
      { step: 5, input: { type: 'setPilotBody', position: null } },
    ],
  }

  it('converts exact times and ordering, distinguishing trimmed inputs from unsupported ones', () => {
    const out = runStimuli(stimuliLog, 0.05)
    expect(out.actions).toEqual([
      { at: 0.03, type: 'forceTag', name: 'Start', value: true },
      { at: 0.03, type: 'setForces', forces: {} },
    ])
    expect(out.excluded).toBe(1)
    expect(out.unsupported.map(u => u.index)).toEqual([3, 4])
    expect(runStimuli(stimuliLog).duration).toBe(2)
  })

  it('round trips an authored movement and refuses malformed or arbitrary worker commands', () => {
    const move = { at: 0, type: 'moveBody', partId: 'case', position: [1, 2, 3], rotation: [0, 0, 0, 1] }
    const spec = { duration: 1, checks: [{ at: 1, tag: 'Run', equals: true }], actions: [move] }
    expect(validateTestSpec(JSON.parse(JSON.stringify(spec)))).toEqual({ ok: true, spec })
    for (const bad of [{ ...move, position: [0, Infinity, 1] }, { ...move, rotation: [0, 0, 0, 0] },
      { ...move, at: 1 }, { ...move, unexpected: true }, { at: 0, type: 'runProgram', runs: [] },
      { at: 0, type: 'setForces', forces: { Value: null } }]) {
      expect(validateTestSpec({ ...spec, actions: [bad] }).ok).toBe(false)
    }
  })

  it('preserves machine PLC actions in order and rejects invalid controls or missing targets', () => {
    const inputs = MACHINE_PLC_ACTIONS.map(action => ({ step: 3, input: { type: 'controlMachinePlc' as const, name: 'Cell2', action } }))
    const notes = new InterventionLog()
    notes.accept(inputs.map(row => interventionNote(row.input, 0.03)!))
    expect(notes.all().map(n => n.machineAction)).toEqual(MACHINE_PLC_ACTIONS)
    const { actions, unsupportedCount } = runStimuli({ ...stimuliLog, inputs })
    expect(unsupportedCount).toBe(0)
    expect(actions).toEqual(inputs.map(row => ({ at: 0.03, ...row.input })))
    const spec = { duration: 1, checks: [{ at: 1, tag: 'Run', equals: true }], actions }
    expect(validateTestSpec(spec)).toEqual({ ok: true, spec })
    for (const bad of [{ name: '' }, { name: 'Wrong::PLC' }, { action: 'reprogram' }, { value: 4 }]) {
      expect(validateTestSpec({ ...spec, actions: [{ ...actions[0], ...bad }] }).ok).toBe(false)
    }
    const named = new PlcGroup([{ controller: 'Cell2', source: '' }])
    expect(() => validatePlcActions(actions, named)).toThrow(/virtual machine PLC named "Cell2"/)
  })
})
