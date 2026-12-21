import { Session } from 'node:inspector/promises'
import type { HeapProfiler } from 'node:inspector'
import { PoseCursor } from '../../src/core/cargoChanges'
import { FrameWireEncoder } from '../../src/sim/frameWire'
import { withGc } from '../bench-factory/timing'
import type { projectEngine } from '../bench-sim/projectEngine'

type Engine = ReturnType<typeof projectEngine>

function run(engine: Engine, timed: boolean) {
  const w = engine.world
  const wire = new FrameWireEncoder()
  const cursor = new PoseCursor()
  const ticks = w.hz * 90
  const samples: { tick: number; start: number; total: number }[] = []
  const solver = new Float64Array(ticks)
  for (let tick = 1; tick <= ticks; tick++) {
    const before = w.phaseMs.solver
    const start = performance.now()
    engine.step()
    if (tick % (w.hz / 60) === 0) {
      const { frame } = w.publicationFrame(true, wire)
      cursor.read(frame)
      w.drainFlowFacts()
      wire.encode(frame.partIds, frame.dressings, frame.shapes, frame.shapeRefs, frame.loads)
    }
    if (timed) {
      samples.push({ tick, start, total: performance.now() - start })
      solver[tick - 1] = w.phaseMs.solver - before
    }
  }
  return { samples, solver, ticks, hash: w.stateHash() + '/' + engine.controller!.stateHash() }
}

function allocations(root: HeapProfiler.SamplingHeapProfileNode, ticks: number) {
  const sites = new Map<string, number>()
  function visit(node: HeapProfiler.SamplingHeapProfileNode, caller: string) {
    const { url, functionName } = node.callFrame
    const site = url.includes('/src/') ? url.split('/src/').pop() + ' ' + functionName : caller
    if (node.selfSize) sites.set(site, (sites.get(site) ?? 0) + node.selfSize)
    for (const child of node.children ?? []) visit(child, site)
  }
  visit(root, 'other')
  const total = [...sites.values()].reduce((a, b) => a + b, 0)
  console.log('Estimated JS bytes/step', Math.round(total / ticks),
    [...sites].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([key, bytes]) => [key, Math.round(bytes / ticks)]))
}

/** Heap sampling changes allocation costs. Time a separate replay with only the GC observer. */
export async function runtimeProfile(create: () => Engine, check: (e: Engine) => void) {
  const session = new Session()
  session.connect()
  let reference: string
  const first = create()
  try {
    await session.post('HeapProfiler.startSampling', { samplingInterval: 16384,
      includeObjectsCollectedByMinorGC: true, includeObjectsCollectedByMajorGC: true })
    const { ticks, hash } = run(first, false)
    const { profile } = await session.post('HeapProfiler.stopSampling')
    allocations(profile.head, ticks)
    check(first)
    reference = hash
  } finally {
    session.disconnect()
    first.dispose()
  }
  globalThis.gc?.()
  const second = create()
  try {
    const result = await withGc(() => run(second, true), 1)
    check(second)
    if (result.hash !== reference) throw Error('Runtime profile changed across passes')
    const slow = result.slowestTicksMs
    const p99 = slow[Math.floor(result.ticks / 100)]!
    console.log('Runtime profile', result.hash, result.gc, {
      p99Ms: p99.total, solverMeanMs: result.solver.reduce((sum, ms) => sum + ms, 0) / result.ticks,
      slowTicks: slow.length, slowWithGc: slow.filter(t => t.gcOverlapMs > 0).length,
      slowSolverMajority: slow.filter(t => result.solver[t.tick - 1]! > t.total / 2).length,
    })
  } finally { second.dispose() }
}
