import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { emptyProject, type ProjectJSON } from '../core/project/project'
import type { SceneJSON } from '../core/types'
import { PlanCache } from './apiPlans'
import { runExperiments, sharedStart, type ExperimentBatch } from './experiments'
import { accumulationScene } from './fixtures/oipConveyor'
import { feederScene } from './fixtures/oipFeeder'
import { readProjectData } from './projectData'
import { ProjectRejected } from './webProject'

function projectOf({ packages, ...scene }: SceneJSON): ProjectJSON {
  return { ...emptyProject(), scene, packages }
}

async function compare(batch: ExperimentBatch) {
  const linked = new PlanCache(async () => { throw Error('Unexpected script host') })
  const scripts = new PlanCache()
  const result = await runExperiments(batch, linked)
  expect(linked.stats()).toMatchObject({ linkedBuilds: 1, layoutBuilds: 0 })
  const reference = await runExperiments(batch, { kept: scripts.kept, factory: project => scripts.factory(project) })
  return result.map((row, i) => {
    const expected = reference[i]!
    if ('error' in row || 'error' in expected) throw Error(JSON.stringify({ row, expected }))
    // Recordings and state hashes are compared within the same backend.
    expect(row).toEqual({ ...expected, worldHash: row.worldHash, plcHash: row.plcHash })
    return row
  })
}

it('runs ad hoc schedules on the same Rust plan and rebinds only valid parameter edits', async () => {
  const project = projectOf(accumulationScene('oip', 1))
  project.stProgram = 'VAR_INPUT Stop: BOOL; END_VAR VAR_OUTPUT Enable: BOOL; END_VAR Enable := NOT Stop;'
  const cache = new PlanCache()
  const results = await runExperiments({
    project, jobs: 1, test: { duration: 1, checks: [{ at: 1, tag: 'Running0', equals: true }] },
    trace: ['Running0', 'Travel0'], variants: [
      { name: 'base' },
      { name: 'typo', params: { belt0: { typo: 1 } } },
      { name: 'slower', params: { belt0: { speed: 0.2 } } },
      { name: 'off', inputs: [{ at: 0, tag: 'Stop', value: true }] },
      { name: 'again' },
    ],
  }, cache)
  expect(results[0]).toMatchObject({ ok: true, steps: 60 })
  expect(results[1]).toMatchObject({ ok: false, error: expect.stringContaining('typo') })
  expect(results[2]).toMatchObject({ ok: true, steps: 60 })
  expect(results[2]).not.toEqual({ ...results[0], name: 'slower' })
  expect(results[3]).toMatchObject({ ok: false, checks: [{ ok: false }] })
  expect(results[4]).toEqual({ ...results[0], name: 'again' })
  expect(cache.stats()).toMatchObject({ linkedBuilds: 2, linkedHits: 2, layoutBuilds: 0 })
})

it('matches measured production, probes, flow, timed snapshots and tag changes for an archived line', async () => {
  const loaded = await readProjectData(readFileSync('examples/plc/Jam-FBD.oip'))
  if (!loaded.ok) throw Error(loaded.errors.join(', '))
  const project = loaded.project
  const result = await compare({ project, jobs: 1, test: project.tests![0]!, cargo: [3, 0, 3],
    trace: ['Start', 'Eye', 'Blocked.ET'], variants: [{ name: 'base' }, { name: 'again' }] })
  expect(result[0]).toMatchObject({ ok: true, measurements: { spawnedTotal: 6, liveCount: 6 } })
  expect(result[1]).toEqual({ ...result[0], name: 'again' })
})

it('counts contact spawns and completed cycles in duration-only experiments', async () => {
  const project = projectOf(feederScene('oip').scene)
  project.stProgram = `VAR_INPUT Start, WaitOut: BOOL; END_VAR
    VAR_OUTPUT Move, Run, Block: BOOL; END_VAR
    Move := Start; Run := Start; Block := WaitOut;`
  const inputs = [{ at: 0, tag: 'Start', value: true }, { at: 0, tag: 'WaitOut', value: true },
    { at: 0.7, tag: 'WaitOut', value: false }]
  const result = await compare({ project, jobs: 1, seconds: 2, variants: [
    { name: 'idle' }, { name: 'make', inputs },
  ] })
  expect(result[0]).toMatchObject({ ok: true, measurements: { spawnedTotal: 0, completedTotal: 0 } })
  expect(result[1]).toMatchObject({ ok: true, measurements: { spawnedTotal: 16, completedTotal: 16, liveCount: 0 } })
  expect(result[1]!.measurements.avgCycleSeconds).toBeCloseTo(0.034375)
})

it('keeps a verified script prefix for callback projects and runs variants in order', async () => {
  const project = projectOf(accumulationScene('sdk', 1))
  const cache = new PlanCache()
  const variants = [true, false, true].map((value, i) => ({
    name: String(i), inputs: [{ tag: 'Enable', value, at: 0.5 }],
  }))
  expect(sharedStart(variants, 1)).toBe(0.5)
  const results = await runExperiments({ project, variants, jobs: 1, seconds: 1 }, cache)
  expect(results.map(r => r.name)).toEqual(['0', '1', '2'])
  expect(results[0]).toMatchObject({ ok: true, steps: 60 })
  expect(results[2]).toEqual({ ...results[0], name: '2' })
  expect(cache.stats()).toMatchObject({ layoutBuilds: 1, linkedBuilds: 0 })
})

it('reports errors after binding without retrying them in the script host', async () => {
  const project = projectOf(accumulationScene('oip', 1))
  const cache = new PlanCache()
  const bound = await cache.linked(project)
  for (const failure of [new ProjectRejected('invalid intervention'), new WebAssembly.RuntimeError('trap')]) {
    const [row] = await runExperiments({ project, jobs: 1, seconds: 1, variants: [{ name: 'failed' }] }, {
      kept: cache.kept, factory: () => { throw Error('Unexpected script retry') },
      linked: async () => ({ ...bound, experiment() { throw failure } }),
    })
    expect(row).toEqual({ name: 'failed', ok: false, error: failure.message })
  }
})
