import { expect, it } from 'vitest'
import { validateTestSpec } from '../core/project/projectTest'
import { runStimuli } from './runStimuli'
import type { RunLog } from './runLog'

const log: RunLog = {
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
  const out = runStimuli(log, 0.05)
  expect(out.actions).toEqual([
    { at: 0.03, type: 'forceTag', name: 'Start', value: true },
    { at: 0.03, type: 'setForces', forces: {} },
  ])
  expect(out.excluded).toBe(1)
  expect(out.unsupported.map(u => u.index)).toEqual([3, 4])
  expect(runStimuli(log).duration).toBe(2)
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
