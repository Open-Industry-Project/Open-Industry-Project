import type { FlowBody, FlowFactTracker } from '../core/flow/flowFacts'
import { CARGO_KIND_BOX, cargoRefKey, type CargoShapeRef } from '../core/frame'
import { growColumn } from '../core/parts/componentColumn'
import { qFromAxisAngle } from '../core/rig/rigPose'
import type { SignalValue } from '../core/signalImage'
import { lineMeasurements } from '../core/simCore'
import { CargoGeometry } from '../core/cargoGeometry'
import { stallStops } from './beltContacts'
import type { beltDrives } from './beltDrives'
import type { BeltSolver } from './beltEngine'
import type { ZoneWatches } from './zoneWatches'
import type { ProjectSpec } from './beltProject'
import { sinkReadout, sinkTags } from './sinkReadout'

type Body = FlowBody & { feed: number; born: number }

export function beltProducts(spec: ProjectSpec) {
  const shapeRefs: Record<string, CargoShapeRef> = Object.create(null)
  const sources = [...spec.spawners, ...(spec.authored ?? [])]
  const keys = sources.map(source => {
    const { product, hx, hy, hz } = source
    const params = 'params' in source ? source.params : { length: hx * 2, height: hy * 2, width: hz * 2 }
    const key = cargoRefKey(product, params)
    shapeRefs[key] = { packageId: product, params }
    return key
  })
  const rotations = spec.spawners.map(s => qFromAxisAngle([0, 1, 0], s.yaw))
  return { sources, keys, shapeRefs, rotations }
}

// Dense frame rows are borrowed until the next step. A cargo id stays
// with its box across removals, including while a test pins it.
function cargoLayout({ sources, keys, shapeRefs }: ReturnType<typeof beltProducts>) {
  let ids = new Uint32Array(0), kinds = new Uint8Array(0)
  let halfExtents = new Float32Array(0), colors = new Float32Array(0)
  const partIds: (string | null)[] = []
  const shapes: string[] = []

  function update(bodies: Body[], first: number) {
    const count = bodies.length
    if (count > ids.length) {
      const n = Math.max(count, 16, 2 * ids.length)
      ids = growColumn(ids, n)
      kinds = growColumn(kinds, n)
      halfExtents = growColumn(halfExtents, 3 * n)
      colors = growColumn(colors, 3 * n)
    }
    for (let i = first; i < count; i++) {
      const b = bodies[i]!
      ids[i] = b.id
      kinds[i] = b.kind
      halfExtents[3 * i] = b.hx
      halfExtents[3 * i + 1] = b.hy
      halfExtents[3 * i + 2] = b.hz
      colors.set(sources[b.feed]!.color, 3 * i)
      partIds[i] = b.partId
      shapes[i] = keys[b.feed]!
    }
    partIds.length = shapes.length = count
    return { count, ids: ids.subarray(0, count), kinds: kinds.subarray(0, count),
      halfExtents: halfExtents.subarray(0, 3 * count), colors: colors.subarray(0, 3 * count), partIds, shapes, shapeRefs }
  }
  return { update }
}

/** Decide releases and removals in the parts phase. Eyes sample that
 * timeline before any writes can replace the previous physics frame. */
export function beltCargo(spec: ProjectSpec, products: ReturnType<typeof beltProducts>, physics: BeltSolver,
  drives: ReturnType<typeof beltDrives>, writable: () => Record<string, SignalValue>, tracker?: FlowFactTracker,
  sensors?: Pick<ZoneWatches, 'watchingZones' | 'sampleZone'>) {
  const keepPoses = !!tracker || !!sensors
  const { spawners, sinks } = spec
  if (sinks.length && (!physics.lanes || !physics.compact)) throw Error('This solver cannot remove cargo')
  const bodies: Body[] = []
  const pinned = new Set<number>()
  const feeds = spawners.map(() => ({ spawned: 0 }))
  const feedById = new Map(spawners.map((s, i) => [s.id, i]))
  const outlets = sinks.map(() => ({ count: 0, time: 0 }))
  const kernel = new CargoGeometry()
  const line = kernel.wasm
  const config: number[] = []
  for (const s of spawners) config.push(s.periodSec, +s.rearm, +s.keepSpacing, +s.disabled)
  for (const { zone: z, precedingFeeds, op } of sinks) {
    config.push(precedingFeeds, +!!op.rate, z.cx, z.cy, z.cz, z.hx, z.hy, z.hz, z.cos, z.sin)
  }
  for (let i = 0; i < products.sources.length; i++) {
    const s = products.sources[i]!, lane = physics.lanes?.[i]?.sinks ?? []
    config.push(s.x, s.y, s.z, lane.length)
    for (const index of lane) {
      const { only } = sinks[index]!.op
      config.push(index, +(!only || only === s.product))
    }
  }
  kernel.data(config.length).set(config)
  const authored = line.line_init(spawners.length, sinks.length)
  if (spec.eyes.length) {
    const d = kernel.data(7 * spawners.length + 9 * spec.eyes.length)
    let at = 0
    for (let i = 0; i < spawners.length; i++) {
      const s = spawners[i]!
      d[at++] = s.hx
      d[at++] = s.hy
      d[at++] = s.hz
      d.set(products.rotations[i]!, at)
      at += 4
    }
    for (const e of spec.eyes) {
      d.set([e.x, e.y, e.z, e.dx, e.dy, e.dz, e.range, e.precedingFeeds, e.precedingSinks], at)
      at += 9
    }
    line.line_eyes()
  }
  const cargo = cargoLayout(products)
  let layout = cargo.update(bodies, 0)
  let dirtyFrom = Infinity
  let previousIds: Uint32Array | undefined, prefix = 0
  let poses = new Float32Array(0)
  let slots = new Uint32Array(0)
  const removedIds: number[] = []
  let removed = new Uint32Array(0)
  const excluded: number[] = []
  let oldCount = 0, firstChange = 0, spawned = authored, completed = 0, cycleSeconds = 0
  let refresh = true
  let packed: Float64Array | undefined
  let zoneRows: number[][] | undefined
  let releaseSlots = new Uint32Array(0)

  function seed() {
    if (!authored) return
    if (!physics.sample) throw Error('This solver cannot sample authored cases')
    if (keepPoses) {
      slots = new Uint32Array(authored)
      poses = new Float32Array(authored * 7)
    }
    for (let i = 0; i < authored; i++) {
      const s = spec.authored![i]!
      const feed = spawners.length + i
      bodies.push({ id: i + 1, feed, born: 0, kind: CARGO_KIND_BOX, hx: s.hx, hy: s.hy, hz: s.hz,
        partId: s.id, product: s.product })
      if (keepPoses) slots[i] = i
    }
    releaseFrom(0)
    physics.sample()
    dirtyFrom = 0
  }

  function releaseFrom(first: number) {
    if (first === bodies.length) return
    if (physics.spawnMany) physics.spawnMany(bodies, first)
    else for (let i = first; i < bodies.length; i++) physics.spawn(bodies[i]!.feed, i)
  }

  function plan(now: number, dt: number, wake: boolean) {
    oldCount = bodies.length
    const watching = sensors?.watchingZones ? zoneRows ??= sinks.map(() => []) : undefined
    if (watching) for (const ids of watching) ids.length = 0
    const rows = physics.outletRows, p = physics.positions
    const existing = sinks.length ? rows?.length ?? oldCount : 0
    wake ||= refresh
    refresh = false
    const d = kernel.data((wake ? feeds.length : 0) + sinks.length + existing * 4)
    let at = 0
    if (wake) for (let i = 0; i < feeds.length; i++) d[at++] = +drives.enabled(i)
    for (let i = 0; i < sinks.length; i++) d[at++] = +drives.blocked(i)
    for (let k = 0; k < existing; k++) {
      const i = rows ? rows[k]! : k
      d[at++] = i
      d[at++] = p[3 * i]!
      d[at++] = p[3 * i + 1]!
      d[at++] = p[3 * i + 2]!
    }
    const result = kernel.data(line.line_plan(now, dt, wake, !!watching))
    spawned = result[0]!
    completed = result[1]!
    cycleSeconds = result[2]!
    firstChange = result[3]!
    if (result[4]) packed = undefined
    at = 10
    for (let n = result[5]!; n; n--) {
      const i = result[at++]!, count = result[at++]!, tag = spawners[i]!.countTag
      feeds[i]!.spawned = count
      if (tag) writable()[tag] = count
    }
    const output = at
    at += 3 * result[6]!
    for (let n = result[7]!; n; n--) watching![result[at++]!]!.push(result[at++]!)
    if (keepPoses && result[8]! > releaseSlots.length) releaseSlots = new Uint32Array(result[8]!)
    for (let n = result[8]!; n; n--) {
      const id = result[at++]!, feed = result[at++]!, s = spawners[feed]!
      if (keepPoses) releaseSlots[bodies.length - oldCount] = result[at]!
      at++
      bodies.push({ id, feed, born: now, kind: CARGO_KIND_BOX,
        hx: s.hx, hy: s.hy, hz: s.hz, partId: null, product: s.product })
    }
    if (sinks.length) {
      if (removed.length < bodies.length) removed = new Uint32Array(Math.max(bodies.length, 2 * removed.length))
      else for (const i of excluded) removed[i] = 0
      excluded.length = 0
      for (let n = result[9]!; n; n--) {
        const row = result[at++]!
        excluded.push(row)
        removed[row] = result[at++]!
      }
    }
    if (watching) for (let i = 0; i < sinks.length; i++) {
      const sink = sinks[i]!
      sensors!.sampleZone(sink.id, sink.zone, watching[i]!)
    }
    at = output
    for (let n = result[6]!; n; n--) {
      const i = result[at++]!, out = outlets[i]!, { op } = sinks[i]!
      out.count = result[at++]!
      out.time = result[at++]!
      if (op.rate || op.count || op.cycle) sinkTags(op, sinkReadout(out, now + dt), writable())
    }
    return firstChange !== bodies.length
  }

  // Only an eye looking through an earlier exit needs the old pose table.
  function sense(rows: readonly number[] | undefined, sampled: boolean) {
    const n = rows?.length ?? spec.eyes.length
    let d = kernel.data(3 * n)
    for (let j = 0; j < n; j++) {
      const i = rows ? rows[j]! : j
      const target = sampled ? physics.target(i) : -1
      d[3 * j] = i
      d[3 * j + 1] = target
      d[3 * j + 2] = target >= 0 ? physics.distance(i) : Infinity
    }
    if (line.line_sense(n, false)) {
      d = kernel.data(3 * n + 10 * oldCount)
      const { positions, quats } = physics
      let at = 3 * n
      for (let i = 0; i < oldCount; i++) {
        const b = bodies[i]!
        for (let k = 0; k < 3; k++) d[at++] = positions[3 * i + k]!
        for (let k = 0; k < 4; k++) d[at++] = quats[4 * i + k]!
        d[at++] = b.hx
        d[at++] = b.hy
        d[at++] = b.hz
      }
      line.line_sense(n, true)
    }
    return d
  }

  function publish(resample: boolean, activeRows?: readonly number[]) {
    removedIds.length = 0
    if (!resample) return
    if (activeRows) {
      if (keepPoses) {
        const { positions, quats } = physics
        for (const i of activeRows) {
          for (let j = 0; j < 3; j++) poses[7 * i + j] = positions[3 * i + j]!
          for (let j = 0; j < 4; j++) poses[7 * i + 3 + j] = quats[4 * i + j]!
        }
      }
      return
    }
    const before = bodies.length
    const shrinking = firstChange < oldCount
    let kept = oldCount
    if (keepPoses || shrinking) {
      if (keepPoses && slots.length < before) {
        slots = growColumn(slots, Math.max(before, 2 * slots.length))
        poses = new Float32Array(7 * slots.length)
      }
      const { positions, quats } = physics
      kept = 0
      for (let i = 0; i < oldCount; i++) {
        if (shrinking && removed[i]) {
          const id = bodies[i]!.id
          pinned.delete(id)
          if (tracker) {
            removedIds.push(id)
          }
          continue
        }
        if (kept !== i) {
          bodies[kept] = bodies[i]!
          if (tracker) slots[kept] = slots[i]!
        }
        if (keepPoses) {
          for (let j = 0; j < 3; j++) poses[7 * kept + j] = positions[3 * i + j]!
          for (let j = 0; j < 4; j++) poses[7 * kept + 3 + j] = quats[4 * i + j]!
        }
        kept++
      }
    }
    if (firstChange === before) return
    if (shrinking) physics.compact!(removed)
    const firstRelease = kept
    for (let i = oldCount; i < before; i++) {
      if (removed[i]) continue
      const b = bodies[i]!
      bodies[kept] = b
      if (keepPoses) {
        const s = spawners[b.feed]!
        slots[kept] = releaseSlots[i - oldCount]!
        tracker?.noteOrigin(b.id, s.id)
        poses[7 * kept] = s.x
        poses[7 * kept + 1] = s.y
        poses[7 * kept + 2] = s.z
        poses.set(products.rotations[b.feed]!, 7 * kept + 3)
      }
      kept++
    }
    bodies.length = kept
    releaseFrom(firstRelease)
    dirtyFrom = Math.min(dirtyFrom, firstChange)
  }

  function feedState(data = kernel.data(line.line_state(0, true))) {
    const start = 4 + 3 * feeds.length + 2 * outlets.length + 2 * bodies.length
    return feeds.map((_, i) => {
      const at = 4 + 3 * i, flags = data[at]!
      return { armed: !!(flags & 1), paused: !!(flags & 2), remaining: data[at + 1]!, spawned: data[at + 2]!,
        used: !!(flags & 4), first: data[start + i]! }
    })
  }

  function capture() {
    const schedule = kernel.data(line.line_state(0, true)).slice()
    return { schedule, bodies: bodies.slice(), feeds: feedState(schedule), pinned: [...pinned],
      outlets: outlets.map(({ count, time }) => ({ count, time })), spawned, completed, cycleSeconds,
      slots: slots.slice(0, bodies.length), capacity: slots.length }
  }

  function restore(state: ReturnType<typeof capture>) {
    kernel.data(state.schedule.length).set(state.schedule)
    line.line_restore(state.bodies.length)
    for (const b of state.bodies) bodies.push(b)
    for (const id of state.pinned) pinned.add(id)
    for (let i = 0; i < feeds.length; i++) feeds[i]!.spawned = state.feeds[i]!.spawned
    for (let i = 0; i < outlets.length; i++) Object.assign(outlets[i]!, state.outlets[i])
    spawned = state.spawned
    completed = state.completed
    cycleSeconds = state.cycleSeconds
    // Surviving tracker slots can be higher than the current live count.
    slots = new Uint32Array(state.capacity)
    slots.set(state.slots)
    poses = new Float32Array(7 * slots.length)
    dirtyFrom = 0
  }

  function stateBytes(tick: number) {
    if (!packed) packed = kernel.data(line.line_state(tick, false)).slice()
    else packed[0] = tick
    return new Uint8Array(packed.buffer)
  }

  function rowOf(id: number) {
    let i = 0, hi = bodies.length
    while (i < hi) {
      const mid = (i + hi) >>> 1
      if (bodies[mid]!.id < id) i = mid + 1
      else hi = mid
    }
    return bodies[i]?.id === id ? i : -1
  }

  function touching(id: number) {
    const i = rowOf(id), b = bodies[i]
    const stops = b && physics.lanes?.[b.feed]?.stops
    return b && stops?.length ? stallStops(spec.stops!, drives.stops.previous, stops, b, poses, i) : []
  }

  return {
    touching: spec.stops?.length ? touching : undefined,
    bodies, feeds, outlets, feedState, sources: products.sources, seed, plan, sense, publish, capture, restore,
    get poses() { return poses },
    get slots() { return slots },
    removedIds,
    // The ID buffers can be reused, but each layout has its own view.
    // A reader that missed two layouts needs the entire table again.
    stablePrefix(ids: Uint32Array | undefined) { return ids && ids === previousIds ? prefix : undefined },
    get layout() {
      if (dirtyFrom !== Infinity) {
        previousIds = layout.ids
        prefix = dirtyFrom
        layout = cargo.update(bodies, dirtyFrom)
        dirtyFrom = Infinity
      }
      return layout
    },
    isHeld: (id: number) => pinned.has(id),
    pin(id: number, on: boolean) {
      const i = rowOf(id)
      if (i < 0 || pinned.has(id) === on || !physics.pin(i, on)) return false
      if (on) pinned.add(id)
      else pinned.delete(id)
      return true
    },
    accepts(id: string) { return feedById.has(id) },
    use(id: string) {
      const feed = feedById.get(id)
      if (feed === undefined) throw Error('Unsupported belt project interaction with ' + id)
      refresh = true
      packed = undefined
      line.line_use(feed)
    },
    measurements: (elapsed: number) => lineMeasurements(elapsed, spawned, bodies.length, completed, cycleSeconds),
    stateBytes,
  }
}
