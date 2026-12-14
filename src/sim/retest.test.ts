import { expect, it } from 'vitest'
import initJolt from 'jolt-physics/wasm'
import { inputPage, RunRecorder, type RunLog } from './runLog'
import { replayResult, retestInputs } from './retest'
import { SimWorld } from './world'
import { PlcGroup } from './plcGroup'

const source = 'PROGRAM Main VAR Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'
const runs = [{ controller: null, source, periodSec: 0.01 }]
const scene = { version: 4 as const, parts: [] }
const base: RunLog = {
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

it('refuses to retest a divergent baseline and reports changes through the end', async () => {
  const jolt = await initJolt()
  const world = new SimWorld(jolt, scene, { hz: 60 })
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
  expect(replayResult(jolt, log, next)).toMatchObject({
    verified: true, checked: 2, programChanged: true, retest: { firstPlcDifference: 60, counts: {} },
  })
  expect(replayResult(jolt, { ...log, finalWorld: log.finalWorld ^ 1 }, next)).not.toHaveProperty('retest')
})
