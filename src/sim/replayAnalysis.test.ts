import { expect, it, vi } from 'vitest'
import { emptyScene } from '../core/scene/scene'
import { LocalPlcLink } from '../plc/link/plcLink'
import contacts from './contactModule'
import { SimulationEngine } from './engine'
import { linked } from './fixtures/linkedWorld'
import { accumulationScene } from './fixtures/oipConveyor'
import { nativePorts } from './nativePlcPlan'
import { NativeReview } from './nativeReview'
import { analyzeRecording } from './replayAnalysis'
import { replayInScriptHost, replayRecording } from './replayRecording'
import type { RunLog } from './runLog'
import type { StateProbe } from './stateAt'
import { worldCatalog } from './webWorld'
import { openWorld } from './worldModule'

const source = `VAR_OUTPUT Answers : ARRAY[0..9999] OF DINT; END_VAR
  VAR j : DINT := 9999; END_VAR
  Answers[j] := Answers[j] + 1;`
const program = { source: source.replace('+ 1', '+ 2'), scanMs: 10 }

async function bank() {
  const wired = { inputs: [], outputs: ['Answers[9999]'] }
  const run = await linked(emptyScene(), [
    { type: 'setDrivenTags', tags: wired.outputs },
    { type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source, wired)]), runs: [{ source, controller: null, periodSec: 0.01, wired }] },
  ])
  await run.step(100, 1)
  await run.session.command({ type: 'writePlcVars', values: { 'Answers[9999]': 2400 } })
  await run.step(100, 2)
  expect(run.transfers).toBe(0)
  return run
}

const probe: StateProbe = {
  times: [1.01, 0, 1, 1.01], include: { plc: true, interventions: true },
  variables: ['Answers[9999]', 'Answers[10000]'],
}

it('reconstructs named cells before each intervention in one linked analysis', async () => {
  const log = await (await bank()).readRun(3)
  const noScriptHost = vi.fn(async (): Promise<never> => { throw Error('Unexpected script-host fallback') })
  const baseline = await replayRecording(log, noScriptHost)
  expect(baseline).toMatchObject({ verified: true, step: 200, checked: 2, baseline: { counts: {}, events: [], omitted: 0 } })
  const boundary = { ...probe, times: [...probe.times, 1.02, 2] }
  const value = await replayRecording(log, noScriptHost, boundary)
  expect(value).toEqual(await replayInScriptHost(log, undefined, boundary))
  expect(value).toMatchObject({ states: [
    { step: 0, plc: null, verified: true },
    { step: 100, plc: { variables: { 'Answers[9999]': 99 }, missing: ['Answers[10000]'] }, verified: true },
    // The paused write settles scan 100. The next scan publishes on step 102.
    { step: 101, plc: { variables: { 'Answers[9999]': 2400 }, outputs: { values: { 'Answers[9999]': 100 } } }, verified: true },
    { step: 102, plc: { variables: { 'Answers[9999]': 2401 } }, verified: true },
    { step: 200, plc: { variables: { 'Answers[9999]': 2499 } }, verified: true },
  ] })
  expect(noScriptHost).not.toHaveBeenCalled()
  await expect(replayRecording(log, noScriptHost, { ...probe, times: [3] })).rejects.toThrow('Exact replay covers')
  const repeated = await replayRecording(log, noScriptHost, undefined, program)
  expect(repeated).toMatchObject({ verified: true, checked: 2, programChanged: true, retest: { firstPlcDifference: 100 } })
  expect(await replayRecording(log, noScriptHost)).toEqual(baseline)
})

it('returns genuine world and PLC mismatches and never retests an invalid baseline', async () => {
  const log = await (await bank()).readRun(3)
  const damaged = (which: 'world' | 'plc'): RunLog => {
    const copy = structuredClone(log)
    const last = copy.checks[1]!
    last[which] = last[which]! ^ 1
    return copy
  }
  for (const mismatch of ['world', 'plc'] as const) {
    const copy = damaged(mismatch)
    const result = await analyzeRecording(copy, undefined, program)
    expect(result).toMatchObject({ verified: false, mismatch, checked: 1, step: 200 })
    expect(result).not.toHaveProperty('retest')
    expect(await analyzeRecording(copy, probe)).toMatchObject({
      divergedBy: 2, states: [{ verified: true }, { verified: true }, { verified: false }],
    })
    expect(await analyzeRecording(copy, { ...probe, times: [0.5] })).not.toHaveProperty('divergedBy')
  }
  expect(await analyzeRecording({ ...log, finalWorld: log.finalWorld ^ 1 })).toMatchObject({
    checked: 2, verified: false, mismatch: 'world', baseline: { firstWorldDifference: 200 },
  })
})

it('matches script-host flow reports and cargo, beam and drive samples', async () => {
  const scene = accumulationScene('oip', 1, 1)
  const engine = new SimulationEngine(await contacts(), scene, { hz: 60, recordInputs: true })
  try {
    engine.input({ type: 'setTags', tags: { Release: true } })
    for (let i = 0; i < 90; i++) engine.step()
    const log = engine.readRun()!
    const sample = { times: [0, 0.5, 1.5], include: { cargo: true, parts: true, interventions: true }, parts: ['belt0', 'missing'] }
    for (const ask of [undefined, sample, { ...sample, parts: [], cargo: [987654] }]) {
      const { physics, ...reference } = await replayInScriptHost(log, undefined, ask)
      expect(physics).toBe(log.physics)
      expect(await analyzeRecording(log, ask)).toEqual(reference)
    }
  } finally {
    engine.dispose()
  }
})

it('delivers an agent report on the desktop review pipe and handles a second retest request', async () => {
  const run = await bank()
  const posted = vi.fn()
  const world = await openWorld(bytes => { void review.receive(bytes) })
  world.catalog(await worldCatalog())
  const review = new NativeReview({
    async open(active) { expect(active).toBe(true) },
    async close() {},
    async send(bytes) { world.command(bytes) },
    async prepare() { throw Error('Unexpected prepared plan') },
    compat() { throw Error('Unexpected replay handoff') },
  })
  vi.stubGlobal('self', { postMessage: posted })
  try {
    await review.command({ analysis: true, port: await run.livePort(), program })
    expect(posted).toHaveBeenCalledOnce()
    expect(posted.mock.calls[0]![0]).toMatchObject({ value: { verified: true, retest: { firstPlcDifference: 100 } } })
  } finally {
    vi.unstubAllGlobals()
  }
})
