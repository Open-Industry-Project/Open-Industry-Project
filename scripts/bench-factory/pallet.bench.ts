import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { cpus } from 'node:os'
import { expect, it } from 'vitest'
import { demoProject, ladderSpec } from '../../src/editor/demo/demoAcceptance'
import { createPlcDemoScene } from '../../src/editor/demo/demoScenes'
import { encodeWorldCommand } from '../../src/core/replayState'
import { openWebProject } from '../../src/sim/webProject'
import type { WebProjectInstance } from '../../src/sim/webProjectInstances'
import { loadedPallet, pickupSampler, placement } from '../lib/palletMeasurement'
import { distribution } from './line.mjs'
import { startCpu } from './timing'

const hz = 120
const ticks = 90 * hz
const rounds = Number(process.env.PALLET_REPS ?? 6)
const workNames = ['islands', 'patches', 'sweeps', 'constraintsSolved', 'atLimit', 'accelerated',
  'supported', 'lifted', 'extraSweeps', 'transported']

function measure(run: WebProjectInstance, spec: ReturnType<typeof ladderSpec>, collectWork: boolean) {
  const steps = new Float64Array(ticks), scans = new Float64Array(ticks), solves = new Float64Array(ticks)
  const counts = collectWork ? workNames.map(() => new Uint32Array(ticks)) : undefined
  const inputs = spec.inputs ?? []
  const pickups = pickupSampler()
  const hash = createHash('sha256')
  let pallet = -1, next = 0
  let motion = run.motion()
  hash.update(motion.ids).update(motion.poses)
  let previous = run.metrics()
  const cpu = startCpu()
  for (let i = 0; i < ticks; i++) {
    while (next < inputs.length && Math.round(inputs[next]!.at * hz) === i) {
      const { tag, value } = inputs[next++]!
      run.input({ type: 'fieldInput', name: tag, value: typeof value === 'object' ? value.text : value })
    }
    const start = performance.now()
    run.step(1)
    steps[i] = performance.now() - start
    const stats = run.metrics()
    scans[i] = stats.plcMs - previous.plcMs
    solves[i] = stats.physicsMs - previous.physicsMs
    previous = stats
    if (counts) {
      if (stats.solver?.length !== counts.length - 1 || stats.transported === undefined) throw Error('Missing solver work')
      for (const [j, n] of stats.solver.entries()) counts[j]![i] = n
      counts.at(-1)![i] = stats.transported
    }
    if ((i + 1) % (hz / 30) === 0) {
      motion = run.motion()
      hash.update(motion.ids).update(motion.poses)
      if (i + 1 === 24 * hz) pallet = loadedPallet(motion)
      if (pickups.layers.length < 3) pickups.sample(motion)
    }
    if ((i + 1) % hz === 0) hash.update(JSON.stringify(run.inspect()))
  }
  const cpuPct = cpu()
  const state = run.inspect()
  const result = placement(motion, pallet)
  const layers = pickups.layers
  expect(next).toBe(inputs.length)
  expect(state.step).toBe(ticks)
  expect(result.palletZ).toBeLessThan(-4)
  expect(result.stacked).toBe(15)
  expect(result.aligned).toBe(15)
  expect(result.maxOffset).toBeLessThan(0.08)
  expect(layers.map(l => [l.ids.length, l.turned])).toEqual([[5, 3], [5, 3], [5, 3]])
  expect(new Set(layers.flatMap(l => l.ids))).toEqual(new Set(result.slots.map(s => s.id)))
  const pickup = Math.max(...layers.map(l => l.maxOffset))
  expect(pickup).toBeLessThan(0.08)
  const stepMs = distribution(steps)
  return {
    stepMs, scanMs: distribution(scans), solverMs: distribution(solves), cpuPct, realTime: 1000 / hz / stepMs.mean,
    scans: state.scans, memoryMiB: { rss: process.memoryUsage().rss / 1024 ** 2 },
    layers, placement: result, pickup, digest: hash.digest('hex'),
    final: { step: state.step, world: state.worldHash, plc: state.plcHash },
    work: counts && Object.fromEntries(workNames.map((key, i) => [key, distribution(counts[i])])),
  }
}

it('repeats the shared Rust palletizer cycle and verifies all twelve project checks', async () => {
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw Error('Expected a positive PALLET_REPS')
  const scene = createPlcDemoScene()
  const spec = ladderSpec(scene)
  const project = { ...demoProject(scene, hz), packages: scene.packages ?? [], tests: [spec] }
  const plan = await openWebProject(encodeWorldCommand(project))
  const trial = plan.test(1)
  expect(trial.checks).toHaveLength(12)
  expect(trial.ok, JSON.stringify(trial.checks.filter(c => !c.ok))).toBe(true)
  const rows = []
  mkdirSync('.bench-sim', { recursive: true })
  const meta = { time: new Date().toISOString(), cpu: cpus()[0]?.model, node: process.version, ticks, hz, variant: 'linked' }
  let digest: string | undefined
  for (let round = -1; round < rounds; round++) {
    globalThis.gc?.()
    const run = plan.instance()
    try {
      const r = measure(run, spec, round < 0)
      expect(r.final).toEqual(trial.final)
      expect(r.scans).toBe(trial.scans)
      if (round < 0) {
        digest = r.digest
        console.log('Solver work per step', r.work)
        appendFileSync('.bench-sim/palletizer-work.jsonl', JSON.stringify({ ...meta, digest, work: r.work }) + '\n')
        continue
      }
      expect(r.digest).toBe(digest)
      appendFileSync('.bench-sim/palletizer.jsonl', JSON.stringify({ ...meta, round, ...r }) + '\n')
      const { mean, p95, p99 } = r.stepMs
      rows.push({ round, mean: mean.toFixed(3), p95: p95.toFixed(3), p99: p99.toFixed(3),
        solver: r.solverMs.mean.toFixed(3), plc: r.scanMs.mean.toFixed(3), pickupMm: (r.pickup * 1000).toFixed(1),
        finalMm: (r.placement.maxOffset * 1000).toFixed(1), stacked: r.placement.stacked })
    } finally { run.dispose() }
  }
  console.table(rows)
  console.log('Palletizer', { digest, checks: trial.checks.length, scans: trial.scans, final: trial.final })
})
