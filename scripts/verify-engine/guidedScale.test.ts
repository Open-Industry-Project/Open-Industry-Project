import initContacts from '../../src/sim/contactModule'
import { expect, it } from 'vitest'
import type { ProjectJSON } from '../../src/core/project/project'
import type { TestSpec } from '../../src/core/project/projectTest'
import { defaultBuilding } from '../../src/core/scene/scene'
import type { Measurements } from '../../src/core/simCore'
import { toSimRate } from '../../src/core/types'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { SimulationEngine } from '../../src/sim/engine'
import { CargoWireEncoder } from '../../src/sim/cargoWire'
import { FrameWireEncoder } from '../../src/sim/frameWire'
import { projectPhysics } from '../../src/sim/projectPhysics'
import { startProject } from '../../src/sim/projectRuntime'
import { saveProjectRun } from '../../src/sim/projectCheckpoint'
import { runProjectTestWithEngine, type ProjectTestFactory } from '../../src/sim/projectTestRunner'
import { loadProject } from '../bench-sim/loadProject'

const catalog = bundledPackagesFromData()
const project = await loadProject('examples/projects/jam-detect', catalog)
const outlet = catalog.find(p => p.id === 'oip.despawner')!
const hz = toSimRate(project.simHz)
const contacts = await initContacts()
const compile = await projectPhysics(async () => contacts)
const test: TestSpec = {
  duration: 24, inputs: project.tests!.find(t => !t.faults?.length)!.inputs,
  checks: [{ at: 23.9, tag: 'JamAlarm', equals: false }, { eventually: true, tag: 'Eye', equals: true }],
}

// One PLC starts the whole hall and supervises the first lane. Every
// other eye has its own tag. Different rates stagger arrivals and exits.
function facility(lanes: number): ProjectJSON {
  const p = structuredClone(project)
  p.packages!.push(outlet)
  const parts = p.scene.parts
  const pitch = 2.5
  const hall = defaultBuilding('hall')
  hall.params.widthSections = Math.max(4, Math.ceil((pitch * lanes + 4) / 10))
  hall.position[2] = (lanes - 1) * pitch / 2
  for (let i = 0; i < lanes; i++) {
    if (i > 0) for (const part of structuredClone(project.scene.parts)) {
      if (part.type !== 'part') throw Error('Expected a belt, a feed and an eye')
      if (part.id === 'belt') part.params.speed = 0.75 + ((i * 29) % 61) * 0.008
      if (part.id === 'infeed') part.params.boxesPerMinute = 20 + (i * 17) % 12
      if (part.id === 'eye') part.params.tag = 'Eye' + i
      part.id += '_' + i
      part.position[2] += pitch * i
      parts.push(part)
    }
    parts.push({ id: 'out_' + i, type: 'part', packageId: outlet.id, position: [3.3, 0.8, pitch * i],
      rotationY: 0, params: { length: 0.58, height: 1, width: 1.2 } })
  }
  parts.push(hall)
  return p
}

function percentile(series: number[], q: number) {
  const sorted = [...series].sort((a, b) => a - b)
  return +sorted[Math.ceil(series.length * q) - 1]!.toFixed(4)
}

interface Sample {
  hash: number
  values: Measurements
  facts: number
}

it('measures repeated continuous lines with a PLC, flow facts and completion counts', async () => {
  const reference: ProjectTestFactory = (scene, settings) => new SimulationEngine(contacts, scene, settings)
  for (const lanes of [32, 1024]) {
    const source = facility(lanes)
    const start = performance.now()
    const automatic = compile(source)
    const compileMs = performance.now() - start
    const engines = lanes === 32 ? [reference, automatic] : [automatic]
    const samples = engines.map(() => ({ runs: [] as number[], ticks: [] as number[], result: null as Sample | null }))
    for (let round = 0; round < 7; round++) {
      for (let j = 0; j < engines.length; j++) {
        const k = (round + j) % engines.length
        const series = samples[k]!
        const timing = { setupMs: 0, simMs: 0, checkMs: 0 }
        let last = 0, hash = 0, values!: Measurements
        const mark = () => {
          const now = performance.now()
          if (last && round >= 2) series.ticks.push(now - last)
          last = now
        }
        const outcome = runProjectTestWithEngine(engines[k]!, source, test, {
          timing, onStep: mark,
          onFinish(run) {
            mark()
            if (engines[k] === automatic) expect(run.physics).toBe('industrial')
            hash = run.world.stateHash()
            values = run.world.measurements()
          },
        })
        expect(outcome.ok).toBe(true)
        expect(values.completedTotal).toBeGreaterThan(8 * lanes)
        expect(values.liveCount + values.completedTotal).toBe(values.spawnedTotal)
        const result = { hash, values, facts: outcome.facts.length }
        if (series.result) expect(result).toEqual(series.result)
        else series.result = result
        if (round >= 2) series.runs.push(timing.simMs / (test.duration * hz))
      }
    }
    for (const [k, series] of samples.entries()) {
      const name = engines[k] === reference ? 'contacts' : 'automatic'
      console.log('BENCH', lanes, name, JSON.stringify({
        ...(name === 'automatic' && { compileMs: +compileMs.toFixed(1) }),
        medianRunStepMs: percentile(series.runs, 0.5), loopP95Ms: percentile(series.ticks, 0.95),
        ...series.result,
      }))
    }
    if (engines.length === 2) {
      const [a, b] = samples.map(s => s.result!.values)
      expect(a!.spawnedTotal).toBe(b!.spawnedTotal)
      expect(a!.completedTotal).toBe(b!.completedTotal)
      expect(Math.abs(a!.avgCycleSeconds - b!.avgCycleSeconds)).toBeLessThan(1 / hz)
    }
  }
})

it('measures a stopped hall with a live PLC and checks restart from a saved step', () => {
  const lanes = 1024
  const source = facility(lanes)
  const create = compile(source)
  const run = create({ ...source.scene, packages: source.packages }, { hz, recordInputs: true })
  expect(run.physics).toBe('industrial')
  run.input({ type: 'setDrivenTags', tags: ['BeltRun', 'Infeed', 'JamAlarm'] })
  run.input({ type: 'runProgram', runs: [{ controller: null, source: source.stProgram!, periodSec: 0.01 }] })
  run.input({ type: 'forceTag', name: 'Start', value: true })
  function advance(target: typeof run, steps: number) {
    for (let i = 0; i < steps; i++) target.step()
  }
  advance(run, 7 * hz)
  run.input({ type: 'forceTag', name: 'Stop', value: true })
  advance(run, 4 * hz)
  const before = run.world.measurements()
  expect(before.liveCount).toBeGreaterThan(lanes)
  const blocks: number[] = []
  for (let i = 0; i < 12; i++) {
    const start = performance.now()
    advance(run, hz)
    if (i >= 2) blocks.push((performance.now() - start) / hz)
  }
  const stopped = run.world.measurements()
  expect(stopped.spawnedTotal).toBe(before.spawnedTotal)
  expect(stopped.completedTotal).toBe(before.completedTotal)
  const mark = saveProjectRun(run, create)
  expect(mark.method).toBe('copy')
  const copy = mark.restore()
  for (const r of [run, copy]) r.input({ type: 'forceTag', name: 'Stop', value: false })
  for (const steps of [1, 1, 1, 3 * hz]) {
    advance(run, steps)
    advance(copy, steps)
    expect(run.world.stateHash()).toBe(copy.world.stateHash())
    expect(run.controller!.stateHash()).toBe(copy.controller!.stateHash())
  }
  expect(run.world.measurements().completedTotal).toBeGreaterThan(before.completedTotal)
  expect(run.readRun()).toEqual(copy.readRun())
  expect(run.world.flowFactsOf({ finish: true })).toEqual(copy.world.flowFactsOf({ finish: true }))
  console.log('BENCH', lanes, 'automatic stopped', JSON.stringify({
    liveCount: before.liveCount, medianStepMs: percentile(blocks, 0.5), restartHash: run.world.stateHash(),
  }))
  run.dispose()
  copy.dispose()
})

it('measures worker publication and retained frames on a running line', () => {
  const lanes = 1024, source = facility(lanes)
  const create = compile(source)
  let expected: Sample | undefined
  const modes = ['worker', 'retained'] as const
  const costs = modes.map(() => ({ ticks: [] as number[], frames: [] as number[] }))
  for (let round = 0; round < 4; round++) for (let j = 0; j < modes.length; j++) {
    const i = (round + j) % modes.length, mode = modes[i]!
    const run = startProject(create, source, true)
    const records = new FrameWireEncoder(), cargo = new CargoWireEncoder()
    try {
      if (!(run instanceof SimulationEngine)) throw Error('Expected the Play engine')
      const world = run.world
      world.recordTagChanges(true)
      run.input({ type: 'forceTag', name: 'Start', value: true })
      for (let tick = 0; tick < hz * 14; tick++) {
        const start = performance.now()
        run.step()
        const sample = performance.now()
        const publish = tick % 3 === 0
        if (publish) {
          if (mode === 'worker') {
            const { frame } = world.publicationFrame(true, records)
            records.encode(frame.partIds, frame.dressings, frame.shapes, frame.shapeRefs)
            cargo.encode(frame, true)
          } else world.frame()
          world.drainTagChanges()
        }
        if (round && tick >= 6 * hz) {
          costs[i]!.ticks.push(sample - start)
          if (publish) costs[i]!.frames.push(performance.now() - sample)
        }
      }
      expect(world.bodyStats().rustSteps).toBe(hz * 14)
      const result = { hash: world.stateHash(), values: world.measurements(), facts: world.flowFactsOf().facts.length }
      if (expected) expect(result).toEqual(expected)
      else expected = result
    } finally {
      run.dispose()
    }
  }
  for (const [i, mode] of modes.entries()) {
    const { ticks, frames } = costs[i]!
    console.log('BENCH', lanes, mode, JSON.stringify({
      medianStepMs: percentile(ticks, 0.5), p95StepMs: percentile(ticks, 0.95),
      medianFrameMs: percentile(frames, 0.5), p95FrameMs: percentile(frames, 0.95), ...expected,
    }))
  }
})
