import { PhysicsProfile } from './physicsProfile'
import { instantiatePartScript } from '../../src/core/parts/partScript'
import { bundledPartData } from '../../src/editor/parts/bundledPackageData'
import type { BehaviorBus } from '../../src/sim/behaviorBus'
import { builtinKind } from '../../src/sim/embeddedBehavior'
import type { ProjectJSON } from '../../src/core/project/project'
import { PoseCursor } from '../../src/core/cargoChanges'
import { FrameWireEncoder } from '../../src/sim/frameWire'
import { projectEngine } from '../bench-sim/projectEngine'

type Engine = ReturnType<typeof projectEngine>
const phases = ['cull', 'behaviors', 'flow', 'drives', 'facets', 'solver'] as const
const columns = ['total', 'parts', 'solver', 'plc', 'upkeep', 'behaviors', 'drives', 'cull', 'flow', 'facets',
  'cargoFrame', 'partFrame', 'metadata', 'other'] as const
type Sample = Record<typeof columns[number], number> & { published: boolean; tick: number; active: number }
const ms = (n: number) => n.toFixed(4)

class ProfileWire extends FrameWireEncoder {
  partMs = 0

  override encodeParts(...args: Parameters<FrameWireEncoder['encodeParts']>) {
    const start = performance.now()
    const fields = super.encodeParts(...args)
    this.partMs = performance.now() - start
    return fields
  }
}

type Metric = typeof columns[number] | 'active'
const mean = (set: Sample[], key: Metric) => set.reduce((sum, r) => sum + r[key], 0) / set.length
const percentile = (sorted: number[], p: number) => sorted[Math.ceil(sorted.length * p) - 1]!

function reportGroup(label: string, rows: Sample[]) {
  if (!rows.length) return
  const times = rows.map(r => r.total).sort((a, b) => a - b)
  console.log(label.padEnd(13), rows.length, rows.filter(r => r.total > 1).length,
    ms(percentile(times, 0.5)), ms(percentile(times, 0.95)), Math.round(mean(rows, 'active')))
}

function summarize(rows: Sample[], hz: number, physics: PhysicsProfile) {
  const ranked = rows.slice().sort((a, b) => a.total - b.total)
  const band = (lo: number, hi: number) => ranked.slice(Math.floor(rows.length * lo), Math.floor(rows.length * hi))
  const typical = band(0.45, 0.55)
  const edge = band(0.94, 0.96)
  const slow = band(0.95, 1)
  console.log('ms/step     mean     p95     p99   slowest 5%   p45-55   p94-96   delta')
  for (const key of columns) {
    if (key === 'behaviors') console.log('Parts detail')
    if (key === 'cull') console.log('Upkeep detail')
    const sorted = rows.map(r => r[key]).sort((a, b) => a - b)
    console.log(key.padEnd(11), ms(mean(rows, key)), ms(percentile(sorted, 0.95)), ms(percentile(sorted, 0.99)),
      ms(mean(slow, key)), ms(mean(typical, key)), ms(mean(edge, key)), ms(mean(edge, key) - mean(typical, key)))
  }
  console.log('Group         ticks >1ms p50 p95 mean active bodies')
  reportGroup('cargo woke', rows.filter(r => physics.wakes.has(r.tick)))
  reportGroup('no cargo wake', rows.filter(r => !physics.wakes.has(r.tick)))
  reportGroup('full poses', rows.filter(r => physics.full.has(r.tick)))
  reportGroup('dense delta', rows.filter(r => physics.denseDelta.has(r.tick)))
  reportGroup('published', rows.filter(r => r.published))
  reportGroup('no frame', rows.filter(r => !r.published))
  reportGroup('slowest 5%', slow)
  reportGroup('first second', rows.filter(r => r.tick <= hz))
  reportGroup('after 1s', rows.filter(r => r.tick > hz))
  for (const [min, max] of [[0, 10], [10, 20], [20, 40], [40, 100], [100, Infinity]] as const) {
    reportGroup(min + '-' + (max === Infinity ? 'up' : max - 1) + ' active', rows.filter(r => r.active >= min && r.active < max))
  }
  for (let start = 0; start < 90; start += 15) {
    reportGroup(start + '-' + (start + 15) + 's', rows.filter(r => r.tick > start * hz && r.tick <= (start + 15) * hz))
  }
  const simulation = rows.map(r => r.total - r.cargoFrame - r.partFrame - r.metadata).sort((a, b) => a - b)
  console.log('Before local publication p95', ms(percentile(simulation, 0.95)), 'over 1 ms', simulation.filter(t => t > 1).length)
  const ticks = new Set(slow.map(r => r.tick))
  console.log('Ticks in slowest 5% on both passes', slow.length - ticks.size,
    'publishing steps in slowest 5%', slow.filter(r => r.published).length)
  const components = [...phases, 'plc', 'cargoFrame', 'partFrame', 'metadata', 'other'] as const
  const baseline = components.map(k => mean(typical, k))
  const counts = new Map<string, number>()
  for (const row of slow) {
    let largest = 0
    for (let i = 1; i < components.length; i++) {
      if (row[components[i]!] - baseline[i]! > row[components[largest]!] - baseline[largest]!) largest = i
    }
    const key = components[largest]!
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  console.log('Largest increase over typical on slowest steps', Object.fromEntries([...counts].sort((a, b) => b[1] - a[1])))
}

/** Profile individual calls during warmup only. Their timers can distort the parts phase. */
function reportCoverage(project: ProjectJSON, world: Engine['world'], ticks: number) {
  const catalog = { components: 0, step: 0, react: 0, passive: 0 }
  for (const { behavior, dir } of bundledPartData()) {
    const { def, error } = instantiatePartScript(behavior)
    if (!def) throw Error(dir + ': ' + error)
    catalog[def.components ? 'components' : def.step ? 'step' : def.react ? 'react' : 'passive']++
  }
  const { bus } = world as unknown as { bus: BehaviorBus }
  const packages = new Map(project.scene.parts.map(p => [p.id, p.type === 'part' ? p.packageId : p.type]))
  const attached = { drives: 0, devices: 0, controllers: 0, passive: 0, scripts: 0 }
  const controllers = new Map<string, number>()
  const scripts = new Map<string, number>()
  let deviceMs = 0
  bus.behaviors.forEach((b, i) => {
    const code = bus.plan.instruction(i)
    const kind = builtinKind(b.handle)
    const id = b.partId ?? '#anon'
    const cost = world.scriptMsByPart.get(id) ?? 0
    if (code > 0) attached.drives++
    else if (code < 0) {
      attached.devices++
      deviceMs += cost
    } else if (kind === 'passive') attached.passive++
    else if (kind) {
      attached.controllers++
      controllers.set(kind, (controllers.get(kind) ?? 0) + cost)
    } else {
      attached.scripts++
      const name = packages.get(id) ?? id
      scripts.set(name, (scripts.get(name) ?? 0) + cost)
    }
  })
  console.log('Component coverage', { catalog, attached, deviceMsPerStep: ms(deviceMs / ticks),
    controllersMsPerStep: Object.fromEntries([...controllers].map(([kind, cost]) => [kind, ms(cost / ticks)])),
    scriptMsPerStep: ms([...scripts.values()].reduce((sum, v) => sum + v, 0) / ticks),
    scriptsByPackageMsPerStep: [...scripts].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([name, cost]) => [name, ms(cost / ticks)]) })
}

/** Count actual spatial lookups once per region, including arrays with many rays. */
function observeRegions(world: Engine['world']) {
  const sensors = world['sensors']
  return (['batch', 'single', 'zoneRegion'] as const).map(name => {
    const region = sensors[name]
    const stats = { name, polls: 0, lookups: 0 }
    const cover = region.cover.bind(region), candidates = region.candidates.bind(region)
    Object.defineProperties(region, {
      cover: { value(...args: Parameters<typeof cover>) {
        stats.polls++
        cover(...args)
      } },
      candidates: { value(...args: Parameters<typeof candidates>) {
        if (region['near'] === undefined) stats.lookups++
        return candidates(...args)
      } },
    })
    return stats
  })
}

export function profileDemo(contacts: Parameters<typeof projectEngine>[0], project: ProjectJSON, check: (engine: Engine) => void) {
  const names = new Map(project.scene.parts.map(p => [p.id, p.name || p.id]))
  let fingerprint: string | undefined
  const rows: Sample[] = []
  const physics = new PhysicsProfile()
  for (let pass = 0; pass < 3; pass++) {
    let plc = 0
    const engine = projectEngine(contacts, project, { perfParts: pass === 0, onScan: elapsed => { plc = elapsed } })
    try {
      const world = engine.world
      const regions = pass === 0 ? observeRegions(world) : undefined
      const ticks = world.hz * 90
      const cursor = new PoseCursor(), wire = new ProfileWire()
      const withoutDressings = new FrameWireEncoder()
      let withMs = 0, withoutMs = 0, entries = 0, changed = 0
      const p = world.phaseMs
      const prev = { ...p }
      let rowReady = false, layerReady = false
      for (let i = 1; i <= ticks; i++) {
        const start = performance.now()
        engine.step()
        const stepped = performance.now()
        let frameEnd = stepped, end = stepped, partFrame = 0
        const published = i % (world.hz / 60) === 0
        if (published) {
          const { frame } = world.publicationFrame(true, wire)
          cursor.read(frame)
          world.drainFlowFacts()
          frameEnd = performance.now()
          partFrame = wire.partMs
          const sent = wire.encode(frame.partIds, frame.dressings, frame.shapes, frame.shapeRefs, frame.loads)
          end = performance.now()
          if (pass === 0) {
            // Isolate the cost of comparing live wrapping film on the same frames.
            const before = performance.now()
            withoutDressings.encode(frame.partIds, undefined, frame.shapes, frame.shapeRefs, frame.loads)
            withoutMs += performance.now() - before
            withMs += end - frameEnd
            entries += frame.dressings?.length ?? 0
            changed += sent.dressings?.length ?? sent.dressingsPatch?.changed.length ?? 0
          }
        }
        if (pass === 0) {
          physics.sample(world, i)
          const tags = world.behaviorTagWrites()
          rowReady ||= tags.RowReady === true
          layerReady ||= tags.LayerReady === true
        } else {
          const sample = { tick: i, active: world.bodyStats().active, published, plc, total: end - start, partFrame, cargoFrame: frameEnd - stepped - partFrame,
            metadata: end - frameEnd, other: stepped - start - plc } as Sample
          for (const k of phases) {
            sample[k] = p[k] - prev[k]
            sample.other -= sample[k]
            prev[k] = p[k]
          }
          sample.parts = sample.behaviors + sample.drives
          sample.upkeep = sample.total - sample.parts - sample.solver - plc
          rows.push(sample)
        }
      }
      check(engine)
      const hash = world.stateHash() + '/' + engine.controller!.stateHash()
      if (fingerprint && fingerprint !== hash) throw Error('Demo changed across runs')
      fingerprint = hash
      console.log('Pass', pass, hash, world.bodyStats())
      if (pass === 0) {
        console.log('Sensor regions', regions)
        physics.report(names)
        reportCoverage(project, world, ticks)
        if (!rowReady || !layerReady) throw Error('Demo did not form a row and layer')
        console.log('Metadata ms/step during warmup', { withDressings: ms(withMs / ticks),
          withoutDressings: ms(withoutMs / ticks), entries, changed })
        const top = (costs: Map<string, number>) => [...costs].sort((a, b) => b[1] - a[1]).slice(0, 8)
          .map(([id, elapsed]) => [names.get(id), id, ms(elapsed / ticks)])
        console.log('Instrumented ms/step', { beams: ms(p.beams / ticks), zones: ms(p.zones / ticks),
          script: ms(p.script / ticks), scripts: top(world.scriptMsByPart), rigs: top(world.rigMsByPart) })
      }
    } finally { engine.dispose() }
  }
  console.log('Measured steps', rows.length, 'over 1 ms', rows.filter(r => r.total > 1).length)
  summarize(rows, project.simHz ?? 60, physics)
}
