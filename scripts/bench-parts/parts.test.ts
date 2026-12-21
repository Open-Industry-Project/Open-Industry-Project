import { createHash } from 'node:crypto'
import initContacts from '../../src/sim/contactModule'
import { expect, it, vi } from 'vitest'
import { allPartDiagnostics, clearPartDiagnostics } from '../../src/core/parts/partDiagnostics'
import { clearPackages } from '../../src/core/parts/partRegistry'
import { validateScene } from '../../src/core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../../src/core/types'
import { buildPackage } from '../../src/sim/buildPackage'
import { SimWorld } from '../../src/sim/world'
import type { BehaviorInput, BehaviorOutput } from '../../src/sim/embeddedBehavior'
import { cylinders } from './batch'
import { ReactiveBatch } from './reactive'
import { belt, cylinder, eye, kernels } from './kernels'

// The scalar WASM path retains the same SDK calls as the JavaScript fixtures.
let compiled: ReturnType<typeof kernels> | undefined
let wasmDefinitions = 0
vi.mock('../../src/core/parts/partScript', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/core/parts/partScript')>()
  return {
    ...original,
    instantiatePartScript(source: string) {
      if (!compiled) return original.instantiatePartScript(source)
      wasmDefinitions++
      return { def: compiled(source), error: '' }
    },
  }
})

// Only these independent, always scheduled rods can advance together. All
// read the same snapshot and none observes another part's writes this tick.
function rodBatch(count: number, wasm: boolean) {
  const data = cylinders(count, wasm)
  const rows = new Map<number, number>()
  let calls = 0
  let time: number | undefined
  return {
    rows,
    bytes: data.bytes,
    get calls() { return calls },
    step(row: number, input: BehaviorInput, dt: number): BehaviorOutput {
      if (time !== input.simTime) {
        time = input.simTime
        data.extend.fill(input.tags?.Extend ? 1 : 0)
        data.advance(dt)
        calls++
      }
      // A frame can retain the joint command after the next simulation step.
      return { tags: {}, joints: { rod: data.x[row]! }, grips: {}, lamps: {}, values: {},
        displays: {}, subPoses: {}, spawns: [], despawns: [] }
    },
  }
}

let batch: ReturnType<typeof rodBatch> | undefined
let reactive: ReactiveBatch | undefined
vi.mock('../../src/sim/behaviorBus', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/sim/behaviorBus')>()
  class BenchBus extends original.BehaviorBus {
    override setPartTags(...args: Parameters<typeof original.BehaviorBus.prototype.setPartTags>) {
      if (!reactive?.queue(args[0], this.driven)) super.setPartTags(...args)
    }
    override clearUses() {
      // Publish scheduled eyes before the parts phase ends and the PLC reads.
      reactive?.flush((b, tags) => super.setPartTags(b, tags))
      super.clearUses()
    }
  }
  return { ...original, BehaviorBus: BenchBus }
})
vi.mock('../../src/sim/embeddedBehavior', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/sim/embeddedBehavior')>()
  return {
    ...original,
    create(...args: Parameters<typeof original.create>) {
      const handle = original.create(...args)
      if (batch && args[0] === cylinder) batch.rows.set(handle, batch.rows.size)
      reactive?.attach(handle, args[0], args[1] ?? '{}', original.meta)
      return handle
    },
    stepDirect(handle: number, input: BehaviorInput, dt: number) {
      const row = batch?.rows.get(handle)
      if (batch && row !== undefined) return batch.step(row, input, dt)
      if (reactive) return reactive.step(handle, input, dt, original)
      return original.stepDirect(handle, input, dt)
    },
  }
})

const Contacts = await initContacts()
const packages = [
  buildPackage({ id: 'bench.belt', name: 'Belt', geometry: {
    kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [6, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }],
    joints: [], bounds: { length: 6, width: 1, top: 0.05, bottom: -0.1 },
  } }, belt),
  buildPackage({ id: 'bench.eye', name: 'Eye', geometry: {
    kind: 'rig', links: [{ name: 'beam', shape: { kind: 'box', size: [0.05, 0.05, 0.05] },
      offset: [0, 0.15, 0], beam: { range: 1.5, axis: [0, 0, 1] } }],
    joints: [], bounds: { length: 0.1, width: 0.1, top: 0.2 },
  } }, eye),
  buildPackage({ id: 'bench.cylinder', name: 'Cylinder', geometry: {
    kind: 'rig', links: [{ name: 'rod', shape: { kind: 'box', size: [0.1, 0.2, 0.1] }, offset: [0, 0.1, 0] }],
    joints: [{ name: 'rod', link: 'rod', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 0.25 }],
    bounds: { length: 0.1, width: 0.1, top: 0.45 },
  } }, cylinder),
]

function sceneFor(n: number) {
  const parts = []
  for (let i = 0; i < n; i++) {
    for (const [k, pkg] of packages.entries()) {
      parts.push({ id: pkg.id + '-' + i, type: 'part', packageId: pkg.id, rotationY: 0,
        position: [0, 1, i * 3 - k * 0.75], params: {} })
    }
  }
  const result = validateScene({ version: SCENE_VERSION, parts, packages })
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.scene
}

const engines = ['js', 'wasm', 'batch-js', 'batch-wasm', 'batch-all'] as const
type Engine = typeof engines[number]
const ticks = 120
function heap() {
  globalThis.gc!()
  return process.memoryUsage().heapUsed
}

function run(scene: SceneJSON, engine: Engine, verify: boolean) {
  clearPackages()
  clearPartDiagnostics()
  wasmDefinitions = 0
  const before = heap()
  const start = performance.now()
  compiled = engine === 'wasm' ? kernels() : undefined
  batch = engine.startsWith('batch-') ? rodBatch(scene.parts.length / 3, engine === 'batch-wasm') : undefined
  reactive = engine === 'batch-all' ? new ReactiveBatch(scene.parts.length) : undefined
  const w = new SimWorld(Contacts, scene, { hz: 60 })
  try {
    for (let i = 0; i < scene.parts.length / 3; i++) w.spawnBoxAt(-1, 1.2, i * 3, 0.15, 0.15, 0.15)
    const initMs = performance.now() - start
    const heapMiB = (heap() - before) / 2 ** 20
    expect(wasmDefinitions).toBe(engine === 'wasm' ? scene.parts.length : 0)
    if (batch) expect(batch.rows.size).toBe(scene.parts.length / 3)
    const hash = createHash('sha256')
    const seen = new Set<boolean>()
    const positions = new Set<number>()
    const go = performance.now()
    for (let t = 0; t < ticks; t++) {
      w.setBehaviorInputTags({ Run: t >= 10 && t < 105, Extend: t < 60 })
      w.step()
      if (!verify) continue
      const f = w.frame()
      if (t === 0) {
        expect(f.count).toBe(scene.parts.length / 3)
        expect(Object.keys(f.joints ?? {})).toHaveLength(f.count)
        expect(Object.keys(f.beamHits ?? {})).toHaveLength(f.count)
      }
      const clear = f.tags?.['bench.eye-0']?.Clear
      if (typeof clear === 'boolean') seen.add(clear)
      positions.add(f.joints?.['bench.cylinder-0']?.rod ?? -1)
      hash.update(JSON.stringify([f.tags, f.joints, f.conveyorSpeeds, f.beamHits, f.lamps, f.values]))
      hash.update(f.positions).update(f.quats)
    }
    const stepMs = (performance.now() - go) / ticks
    if (batch) expect(batch.calls).toBe(ticks)
    if (reactive && verify) {
      const s = reactive.stats
      expect(s.driveGroups).toBe(3)
      expect(s.driveCalls).toBe(3 * s.drives)
      expect(s.eyeCalls).toBeGreaterThan(s.eyes)
      expect(s.eyeCalls).toBeLessThan(s.eyes * ticks)
      console.log('scheduled work', s)
    }
    expect(allPartDiagnostics()).toEqual([])
    expect(w.physicsErrors.steps).toBe(0)
    if (verify) {
      expect(seen.size).toBe(2)
      expect(positions.has(0.25)).toBe(true)
      expect(w.frame().joints?.['bench.cylinder-0']?.rod).toBe(0)
      expect(w.frame().positions[0]).toBeGreaterThan(0)
    }
    return { initMs, heapMiB, stepMs, fingerprint: hash.digest('hex'), batchBytes: (batch?.bytes ?? 0) + (reactive ? scene.parts.length : 0) }
  } finally {
    w.dispose()
    compiled = undefined
    batch = undefined
    reactive = undefined
    clearPackages()
  }
}

it.runIf(!!process.env.PARTS_PROJECT)('checks scheduled batches against a saved project', async () => {
  const { prepare, simulate } = await import('./project')
  const project = await prepare(process.env.PARTS_PROJECT!)
  function trial(enabled: boolean, verify: boolean) {
    clearPartDiagnostics()
    reactive = enabled ? new ReactiveBatch(project.scene.parts.length) : undefined
    try {
      const result = simulate(Contacts, project, verify)
      expect(allPartDiagnostics()).toEqual([])
      if (verify && reactive) {
        console.log('scheduled work', reactive.stats)
        expect(reactive.stats.driveCalls + reactive.stats.eyeCalls).toBeGreaterThan(0)
      }
      return result
    } finally {
      reactive = undefined
    }
  }
  const baseline = trial(false, true)
  expect(trial(true, true).fingerprint).toBe(baseline.fingerprint)
  const samples: number[][] = [[], []]
  for (const mode of [0, 1, 1, 0, 1, 0, 0, 1]) samples[mode]!.push(trial(!!mode, false).stepMs)
  console.log('SHA-256', baseline.fingerprint, 'JS / grouped ms per step', samples.map(median), samples)
})

function median(values: number[]) {
  values.sort((a, b) => a - b)
  const mid = values.length / 2
  return (values[mid - 1]! + values[mid]!) / 2
}

it('updates independent rows across a WASM page boundary', () => {
  const count = 8201
  const js = cylinders(count, false)
  const wasm = cylinders(count, true)
  for (let i = 0; i < count; i++) js.x[i] = i / (4 * count)
  wasm.x.set(js.x)
  for (const dt of [1 / 60, 1 / 120, 0.2, 0.6]) {
    for (let i = 0; i < count; i++) js.extend[i] = (i + js.extend[i]! + 1) % 3 === 0 ? 1 : 0
    wasm.extend.set(js.extend)
    js.advance(dt)
    wasm.advance(dt)
    expect(wasm.x).toEqual(js.x)
    expect(wasm.extend).toEqual(js.extend)
  }
})

it.skipIf(!!process.env.PARTS_PROJECT)('compares scalar and batched execution over the same 60 Hz simulation', () => {
  for (const cells of [1, 100, 1000]) {
    const scene = sceneFor(cells)
    const reference = run(scene, 'js', true)
    for (const engine of engines.slice(1)) {
      expect(run(scene, engine, true).fingerprint, engine).toBe(reference.fingerprint)
    }
    console.log(cells, 'cell(s), SHA-256', reference.fingerprint)
    const samples = new Map<Engine, ReturnType<typeof run>[]>()
    for (const engine of engines) samples.set(engine, [])
    const rotated = [...engines.slice(2), ...engines.slice(0, 2)]
    for (const order of [engines, [...engines].reverse(), rotated, [...rotated].reverse()]) {
      for (const engine of order) {
        samples.get(engine)!.push(run(scene, engine, false))
      }
    }
    for (const [engine, runs] of samples) {
      const steps = runs.map(r => r.stepMs)
      console.log(engine, 'init ms', median(runs.map(r => r.initMs)).toFixed(2),
        'heap MiB', median(runs.map(r => r.heapMiB)).toFixed(2), 'batch bytes', runs[0]!.batchBytes,
        'step ms', median(steps).toFixed(4), 'step samples', steps.map(n => n.toFixed(4)).join(', '))
    }
  }
})
