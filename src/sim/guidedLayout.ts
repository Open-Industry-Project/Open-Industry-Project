import { GROUND_FRICTION } from './bodyFactory'
import type { CaseSource, ProjectSpec } from './beltProject'
import { caseOrder } from './guidedOrder'
import { layoutData, layoutKernel } from './layoutKernel'

export const LANE_WORDS = 22
export const QUIET_TIME = 21
export const CASE_WORDS = 12
export const JOIN_WORDS = 3
export const STOP_WORDS = 6

// Keep part ids and package objects on the host. A guard needs the row of
// its own belt so the compiler can distinguish it from a building wall.
function writeProject(spec: ProjectSpec, sources: CaseSource[]): void {
  const { belts, solids, eyes, sinks, stops = [] } = spec
  const panels = belts.reduce((n, b) => n + (b.panels?.length ?? 0), 0)
  const d = layoutData(9 + belts.length * 10 + panels * 6 + solids.length * 10 +
    eyes.length * 7 + sinks.length * 6 + sources.length * 9 + stops.length * 12)
  const beltRows = new Map(belts.map((b, i) => [b.id, i]))
  let at = 0
  function row(...values: number[]) {
    d.set(values, at)
    at += values.length
  }
  function body(b: ProjectSpec['solids'][number]) {
    row(b.x, b.y, b.z, b.hx, b.hy, b.hz, b.yaw, b.friction)
  }
  row(belts.length, solids.length, eyes.length, sinks.length, sources.length, spec.spawners.length,
    stops.length, spec.groundHalf ?? Infinity, GROUND_FRICTION)
  for (const belt of belts) {
    body(belt)
    row(belt.drive.authored * belt.drive.sign, belt.panels?.length ?? 0)
    if (belt.panels) for (const p of belt.panels) row(p.x, p.y, p.hx, p.hy, p.c, p.s)
  }
  for (const wall of solids) {
    body(wall)
    row(beltRows.get(wall.id) ?? belts.length, wall.pitch ?? 0)
  }
  for (const e of eyes) row(e.x, e.y, e.z, e.dx, e.dy, e.dz, e.range)
  for (const { zone: z } of sinks) row(z.cx, z.cz, z.hx, z.hz, z.cos, z.sin)
  for (const feed of sources) {
    body(feed)
    row(feed.mass)
  }
  for (const stop of stops) {
    body(stop)
    row(stop.baseHx, stop.baseTop, stop.pos[1], stop.op.stroke)
  }
}

function invalidLayout(spec: ProjectSpec, feeds: CaseSource[], code: number, i: number): never {
  const belt = spec.belts[i]?.id
  const feed = feeds[i]?.id
  const stop = spec.stops?.[i]?.id
  switch (code) {
    case 1: throw Error('Guided physics requires straight belts with one fixed feed per lane')
    case 2: throw Error('Guided physics requires parallel lanes at ' + belt)
    case 3: throw Error('Guided physics requires separate lanes or aligned, level belts facing the same way at ' + belt)
    case 4: throw Error('Guided physics requires separate lanes or adjoining belt ends at ' + belt)
    case 5: throw Error('Expected level decks at ' + belt)
    case 6: throw Error('Expected level ends at ' + belt)
    case 7: throw Error('No guided belt under ' + feed)
    case 8: throw Error('Guided boxes must align with their belt on ' + feed)
    case 9: throw Error('Guided feed must place whole boxes above the deck on ' + feed)
    case 10: throw Error('A guided box can span at most two belts on ' + feed)
    case 11: throw Error('Guided boxes intersect a guard on ' + spec.solids[i]!.id)
    case 12: throw Error('Guided path reaches a wall or the edge of the floor on ' + belt)
    case 13: throw Error('Multiple feeds on guided belt ' + belt)
    case 14: throw Error('Expected aligned, separate boxes with the same dimensions and mass at ' + feed)
    case 15: throw Error('Expected a level surface under the blade')
    case 16: throw Error('Expected a transverse blade seated on the deck at ' + stop)
    case 17: throw Error('Box feed intersects blade stop ' + stop)
    case 18: throw Error('Intersecting blade stop ' + stop)
    case 19: throw Error('Invalid blade stop')
    default: throw Error('Invalid guided layout')
  }
}

/** The compiler returns references for the host and a ready-to-copy solver image. */
export function guidedLayout(spec: ProjectSpec) {
  const sources = spec.authored ? [...spec.spawners, ...spec.authored] : spec.spawners
  writeProject(spec, sources)
  const d = layoutData(layoutKernel().guided_layout())
  if (d[0]) invalidLayout(spec, sources, d[0], d[1]!)
  let at = 1
  const read = () => d[at++]!
  const lanes = read(), hits = read(), junctions = read(), joinCount = read()
  const bounds = read(), outlets = read(), stopRows = read(), stopCount = read()
  const segments = read(), ordered = read(), start = read()
  const feeds = Array.from({ length: lanes }, () => {
    const feed = sources[read()]!
    const lane = read(), sign = read(), count = read(), sinkCount = read()
    const joins = Array.from({ length: count }, () => ({ at: read(), lane: read(), sign: read(), mu: read() }))
    const sinks = Array.from({ length: sinkCount }, read)
    return { lane, sinks, y: feed.y, id: feed.id, sign, joins }
  })
  const attachments = spec.stops ? feeds.map(() => [] as number[]) : undefined
  const placements = sources.map(() => {
    const lane = read()
    return { lane, s: read(), y: read(), sinks: feeds[lane]!.sinks, stops: attachments?.[lane] }
  })
  const stops = Array.from({ length: stopCount }, () => {
    const lane = read(), index = read(), y = read()
    attachments![lane]!.push(index)
    return { lane, index, y }
  })
  const eyes = spec.eyes.length
  const eyeLane = Int32Array.from({ length: eyes }, read)
  const shared = new Set<number>()
  for (let i = 0; i < lanes; i++) if (read()) shared.add(i)
  const order = ordered ? caseOrder(Array.from({ length: spec.authored!.length }, read)) : undefined
  if (at !== start) throw Error('Invalid guided solver image')
  const initial = d.slice(start)
  return { feeds, placements, order, spawnCount: spec.spawners.length, initial, hits, bodies: initial.length,
    junctions, joinCount, bounds, outlets, stopRows, stops, eyeLane, shared, segments, eyes }
}

export type GuidedLayout = ReturnType<typeof guidedLayout>
