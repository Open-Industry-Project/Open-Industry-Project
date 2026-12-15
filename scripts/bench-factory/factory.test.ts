import { appendFileSync, mkdirSync } from 'node:fs'
import { cpus } from 'node:os'
import initJolt from 'jolt-physics/wasm'
import { expect, it } from 'vitest'
import { PoseCursor } from '../../src/core/cargoChanges'
import { allPartDiagnostics, clearPartDiagnostics } from '../../src/core/parts/partDiagnostics'
import { SCENE_VERSION } from '../../src/core/types'
import { PROJECT_VERSION, type ProjectJSON } from '../../src/core/project/project'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { gcOverlap, startCpu, withGc } from './timing'
import { joltWorkerLimit } from '../../src/sim/joltThreads'
import { physicsCapacity } from '../../src/sim/physicsStep'
import { FrameWireEncoder } from '../../src/sim/frameWire'
import { projectEngine } from '../bench-sim/projectEngine'
import { cases, distribution, factory, kinds, requiredBodies } from './line.mjs'

const variant = process.env.BENCH_JOLT ?? 'wasm'
if (variant !== 'wasm' && variant !== 'mt') throw new Error('BENCH_JOLT must be wasm or mt')
const cores = globalThis.navigator?.hardwareConcurrency ?? 4
const requested = process.env.FACTORY_WORKERS
if (requested !== undefined && variant !== 'mt') throw new Error('FACTORY_WORKERS requires BENCH_JOLT=mt')
const workers = variant === 'mt' ? joltWorkerLimit(cores, requested === undefined ? undefined : Number(requested)) : undefined
const jolt = variant === 'mt' ? await (await import('jolt-physics/wasm-multithread')).default() : await initJolt()
const settings = new jolt.JoltSettings()
const defaults = { mMaxBodies: settings.mMaxBodies, mMaxContactConstraints: settings.mMaxContactConstraints }
jolt.destroy(settings)
const packages = bundledPackagesFromData().filter(p => kinds.includes(p.id))

const warm = 60
const ticks = 120
const hz = 60
const mib = 1024 ** 2

function measure(project: ProjectJSON, cargo: number, profile: boolean) {
  clearPartDiagnostics()
  globalThis.gc!()
  const base = process.memoryUsage()
  const start = performance.now()
  let plc = 0
  const engine = projectEngine(jolt, project, { benchWorkers: workers, perfParts: profile, onScan(ms) { plc += ms } })
  try {
    const w = engine.world
    const initMs = performance.now() - start
    const bodies = w.bodyStats()
    if (allPartDiagnostics().length || bodies.behaviorCount !== project.scene.parts.length - cargo) {
      throw new Error(JSON.stringify({ bodies, diagnostics: allPartDiagnostics().slice(0, 2) }))
    }
    const encoder = new FrameWireEncoder()
    const poses = new PoseCursor()
    function publish() {
      const { frame: f } = w.publicationFrame(true, encoder)
      poses.read(f)
      encoder.encode(f.partIds, f.dressings, f.shapes, f.shapeRefs, f.loads)
      w.drainFlowFacts()
    }
    for (let i = 0; i < warm; i++) {
      engine.step()
      publish()
    }
    const warmupFacetMs = w.phaseMs.facets
    const first = w.frame()
    if (first.count !== cargo || Object.keys(first.beamHits ?? {}).length !== bodies.behaviorCount / 2) throw new Error('Incomplete factory')
    const initial = first.positions.slice()
    const heap = process.memoryUsage()
    const phases = { ...w.phaseMs }
    const before = w.scriptPerf()
    const scans = engine.controller!.snapshot({ watch: false }).scansRun
    plc = 0
    const samples = []
    let previous = phases
    let previousPlc = 0
    let publication = 0
    let heapHigh = heap.heapUsed
    const readCpu = startCpu()
    for (let i = 0; i < ticks; i++) {
      const t = performance.now()
      engine.step()
      const frameStart = performance.now()
      publish()
      const end = performance.now()
      publication += end - frameStart
      // Read the cumulative timers outside the measured interval. Keep each slow tick's phases together.
      const current = { ...w.phaseMs }
      samples.push({ start: t, tick: warm + i + 1, total: end - t, plc: plc - previousPlc,
        behaviors: current.behaviors - previous.behaviors, physics: current.solver - previous.solver,
        flow: current.flow - previous.flow, drives: current.drives - previous.drives,
        cull: current.cull - previous.cull, facets: current.facets - previous.facets, publication: end - frameStart })
      previous = current
      previousPlc = plc
      if (i % 10 === 9) heapHigh = Math.max(heapHigh, process.memoryUsage().heapUsed)
    }
    const cpuPct = readCpu()
    const steps = samples.map(s => s.total)
    const per = (key: keyof typeof phases) => (w.phaseMs[key] - phases[key]) / ticks
    const final = w.frame()
    if (w.physicsErrors.steps || allPartDiagnostics().length || final.count !== cargo) throw new Error('Incomplete simulation: ' + JSON.stringify({
      physics: w.physicsErrors, diagnostics: allPartDiagnostics().slice(0, 2), actual: final.count, cargo,
    }))
    let moved = 0
    let travel = 0
    for (let i = 0; i < cargo; i++) {
      if (final.positions[3 * i + 1]! < 1) throw new Error('Cargo fell off the line')
      const delta = Math.abs(final.positions[3 * i]! - initial[3 * i]!)
      if (delta > 0.05) moved++
      travel += delta
    }
    const phasesMs = { plc: plc / ticks, behaviors: per('behaviors'), drives: per('drives'), physics: per('solver'),
      flow: per('flow'), cull: per('cull'), facets: per('facets'), publication: publication / ticks }
    const table = engine.controller!.snapshot({ watch: false })
    const memory = process.memoryUsage()
    return { initMs, warmupFacetMs, ...w.bodyStats(), moved, displacementM: travel / cargo, scans: table.scansRun - scans, fingerprint: [w.stateHash(), engine.controller!.stateHash()],
      stepMs: distribution(steps), overBudget: steps.filter(ms => ms > 1000 / hz).length, phasesMs, samples, cpuPct,
      detailMs: { beams: per('beams'), sdk: per('script'), body: (w.scriptPerf().scriptBody - before.scriptBody) / ticks },
      memoryMiB: { heapGrowth: (memory.heapUsed - base.heapUsed) / mib, heapHigh: heapHigh / mib, rss: memory.rss / mib,
        external: memory.external / mib, wasmHeap: jolt.HEAP8.buffer.byteLength / mib } }
  } finally {
    engine.dispose()
  }
}

it('counts only the union of GC intervals within each tick', () => {
  const events = [
    { startTime: 1, duration: 6 },
    { startTime: 5, duration: 1 },
    { startTime: 6, duration: 2 },
    { startTime: 9, duration: 3 },
  ]
  expect(gcOverlap(events, 4, 10)).toBe(5)
  expect(gcOverlap(events, 10, 15)).toBe(2)
  expect(gcOverlap(events, 8, 9)).toBe(0)
})

it('profiles factory scaling', async () => {
  mkdirSync('.bench-sim', { recursive: true })
  const meta = { layout: 1, variant, cores, workers: workers ?? 0, time: new Date().toISOString(), cpu: cpus()[0]?.model, node: process.version, hz, warm, ticks, bodyLimit: defaults.mMaxBodies }
  const rows = []
  for (const options of cases(process.env)) {
    const needed = requiredBodies(options)
    const capacity = physicsCapacity(options.parts + options.cargo, defaults)
    if (needed > capacity.bodies || options.parts / 2 > capacity.facets) throw new Error('Factory exceeds physics capacity')
    const { parts, program } = factory(options)
    const project: ProjectJSON = { version: PROJECT_VERSION, name: 'Factory', packages,
      scene: { version: SCENE_VERSION, parts }, stProgram: program, stScanMs: 10, simHz: hz }
    const result = await withGc(() => measure(project, options.cargo, false), 1000 / hz)
    if (result.bodies !== needed) throw new Error('Update the body estimate for this layout: ' + result.bodies + ' vs ' + needed)
    if (options.mode === 'production' && result.moved !== options.cargo) throw new Error('Stopped cargo on producing line: ' + result.moved)
    if (options.mode === 'idle' && result.moved) throw new Error('Unexpected movement on idle line')
    if (options.mode === 'congested' && result.displacementM > 0.5) throw new Error('Queue failed to accumulate')
    if (result.scans !== 200) throw new Error('Unexpected scan count')
    const profile = measure(project, options.cargo, true)
    if (String(result.fingerprint) !== String(profile.fingerprint)) throw new Error('Instrumentation changed the run')
    const record = { ...meta, limit: capacity.bodies, contactLimit: capacity.contacts, facetLimit: capacity.facets,
      ...options, ...result, detailMs: profile.detailMs }
    const { stepMs, phasesMs, overBudget, bodies } = result
    rows.push({ ...options, bodies, warmupFacetMs: result.warmupFacetMs.toFixed(2),
      meanMs: stepMs.mean.toFixed(2), p95Ms: stepMs.p95.toFixed(2), worstMs: stepMs.max.toFixed(2),
      misses: overBudget, gcMisses: result.gc.misses, physicsMs: phasesMs.physics.toFixed(2), behaviorsMs: phasesMs.behaviors.toFixed(2) })
    appendFileSync('.bench-sim/factory.jsonl', JSON.stringify(record) + '\n')
  }
  console.table(rows)
})
