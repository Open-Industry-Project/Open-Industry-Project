// The line as a graph: which conveying part hands cargo to which, read from where the parts stand.
//
// Nothing is stored. A join is found by asking the snap engine where a conveyor would seat against its neighbour
// from its own pose: an answer that leaves it where it is means the two are mated, and the answer's join label
// says which end met which socket (an end, a flank, a named port). Which way cargo crosses comes from the end's
// own rule (a conveyor discharges at one end) and a port's `flow`. So the graph agrees with the guards and seams
// the same scene derives, and a part placed by coordinates is in it only when the coordinates are a seat.
//
// A feed and a sink are in it too. Which part is one is read from its script: a part that calls `ctx.spawn` makes
// cargo and one that calls `ctx.despawn` removes it. A feed is joined to the conveying part it stands over, and a
// sink to each conveying part its volume reaches.
//
// A robot is in it as well. Its jobs are data (flow/robotCarries.ts), so each job's pick and place points are known:
// the conveying part under a pick is joined to the robot, and the robot to the one under a place. A part that moves a
// gripper from its own script is a node with no joins, because its program is code.
//
// It is a set of facts for a reader that wants the line's shape (an agent, check-layout, a guide). It says what the
// geometry offers, not what the program does: a divert is listed whether or not anything pushes cargo down it.

import { conveyingSurfaceAt } from '../conveyor/conveyorSurface'
import { blankNonCode } from '../determinism'
import { bedBodyBounds, isConveyorLike, partFootprint, toLocalXZ, toWorldXZ } from '../parts/partGeometry'
import type { PartPackage } from '../parts/partPackage'
import { getPackage } from '../parts/partRegistry'
import { qApply, resolvedBoxSize, rigWorldPoses, type RigParams } from '../rig/rigPose'
import { partLocalPorts, partPortsOf } from '../parts/partPorts'
import { isOutputEnd, snapConveyor, snapPorts } from '../snap/snapConveyor'
import type { SnapCandidate } from '../snap/snapFeatures'
import { robotCarriesOf, robotDeclOfPackage } from './robotCarries'
import type { PartInstance } from '../types'

/** a conveyor the snap would move less than this (m), and turn less than MATED_TURN (rad), is mated */
export const MATED_MOVE = 0.005
export const MATED_TURN = 0.01

/** does the snap's answer leave `part` where it stands */
export function staysPut(part: PartInstance, c: SnapCandidate): boolean {
  const move = Math.hypot(c.pose.position[0] - part.position[0], c.pose.position[1] - part.position[1], c.pose.position[2] - part.position[2])
  const d = (c.pose.rotationY - part.rotationY) % (2 * Math.PI)
  const turn = Math.abs(d > Math.PI ? d - 2 * Math.PI : d < -Math.PI ? d + 2 * Math.PI : d)
  return move <= MATED_MOVE && turn <= MATED_TURN
}

export interface LineNode {
  id: string
  name?: string
  packageId: string
  /** `feed`: it makes cargo. `sink`: it removes cargo. `robot`: it carries cargo by jobs the graph reads.
   *  `handler`: it carries cargo by a program in its script, which the graph does not read. Absent on a part that
   *  conveys. */
  role?: LineRole
  /** the ports the part declares, by name */
  ports?: string[]
}

/**
 * - `end`: one conveyor's discharging end onto the next one's receiving end
 * - `merge`: a discharging end onto another's flank
 * - `divert`: a receiving end at another's flank, which takes what is pushed or turned off that conveyor
 * - `port`: an end on a part's named port
 * - `carries`: a conveyor and the ported part seated in its bed (a transfer), which takes cargo off it or puts it on
 * - `feeds`: a feed and the conveying part it drops onto
 * - `sinks`: a conveying part and the sink whose volume reaches it
 * - `picks`: a conveying part and the robot that takes cargo off it in one of its jobs
 * - `places`: a robot and the conveying part one of its jobs puts cargo on
 */
export type LineJoinKind = 'end' | 'merge' | 'divert' | 'port' | 'carries' | 'feeds' | 'sinks' | 'picks' | 'places'

export type LineRole = 'feed' | 'sink' | 'robot' | 'handler'

export interface LineJoin {
  /** cargo travels from this part */
  from: string
  /** to this one */
  to: string
  kind: LineJoinKind
  /** the port's name, on a `port` join */
  port?: string
  /** where they meet, in world space (m) */
  at: [number, number, number]
}

/** Two mated ends that cannot pass cargo: both discharge (`headOn`) or both receive (`apart`). */
export interface LineDeadJoin {
  a: string
  b: string
  why: 'headOn' | 'apart'
  at: [number, number, number]
}

export interface LineGraph {
  nodes: LineNode[]
  joins: LineJoin[]
  dead: LineDeadJoin[]
  /** conveying parts nothing hands cargo to: no neighbour and no feed. Something else loads them (a robot, a
   *  person), or a feed is missing. */
  starts: string[]
  /** conveying parts that hand cargo to nothing: no neighbour and no sink */
  ends: string[]
}

interface Placed {
  part: PartInstance
  /** it has a bed the snap engine joins */
  conveyor: boolean
  ported: boolean
  /** it carries cargo: a bed, a port, or a declared `conveyor` the snap engine does not join (a flex conveyor) */
  conveys: boolean
  role?: LineRole
  x: number
  z: number
  /** plan radius about the origin that holds the footprint (m) */
  r: number
}

function placed(part: PartInstance): Placed | null {
  if (part.type !== 'part') return null
  try {
    const pkg = getPackage(part.packageId)
    const conveyor = isConveyorLike(part)
    const ported = partLocalPorts(part).length > 0
    const conveys = conveyor || ported || pkg?.conveyor !== undefined
    const role = conveys || !pkg ? undefined : cargoRoleOf(pkg)
    if (!conveys && !role) return null
    const fp = partFootprint(part)
    const r = fp ? Math.hypot(Math.abs(fp.cx ?? 0) + fp.hx, Math.abs(fp.cz ?? 0) + fp.hz) : 0
    return { part, conveyor, ported, conveys, ...(role ? { role } : {}), x: part.position[0], z: part.position[2], r }
  } catch {
    // a part whose package does not resolve is not in the graph
    return null
  }
}

/** does `part`'s origin stand inside `host`'s footprint in plan, within 0.2 m of its height */
function standsIn(part: PartInstance, host: PartInstance): boolean {
  const fp = partFootprint(host)
  if (!fp || Math.abs(part.position[1] - host.position[1]) > 0.2) return false
  const l = toLocalXZ(host, part.position[0], part.position[2])
  return Math.abs(l.x - (fp.cx ?? 0)) <= fp.hx && Math.abs(l.z - (fp.cz ?? 0)) <= fp.hz
}

const ROLES = new WeakMap<PartPackage, LineRole | null>()

/**
 * What a part does to the cargo of a line, read from its script: `feed` when it calls `ctx.spawn`, `sink` when it
 * calls `ctx.despawn` and never spawns. Comments and strings are not read. A part that does both (it swaps one
 * product for another) is a feed. A part that does neither and runs the host's robot controller is a `robot`, and one
 * whose rig has a gripper is a `handler`.
 */
export function cargoRoleOf(pkg: PartPackage): LineRole | undefined {
  let role = ROLES.get(pkg)
  if (role === undefined) {
    const code = blankNonCode(pkg.behavior ?? '')
    const grips = pkg.geometry.kind === 'rig' && pkg.geometry.links.some((l) => l.grip !== undefined)
    role = /\bctx\s*\.\s*spawn\s*\(/.test(code) ? 'feed' : /\bctx\s*\.\s*despawn\s*\(/.test(code) ? 'sink' : robotDeclOfPackage(pkg) ? 'robot' : grips ? 'handler' : null
    ROLES.set(pkg, role)
  }
  return role ?? undefined
}

/** how far above a conveying part's top a feed may sit and still be dropping onto it (m) */
const DROP_REACH = 3
/** how far above a conveying part's top a robot's grip point may be and still be at it: the load's height (m) */
const GRIP_REACH = 1.5

/**
 * The conveying part a feed drops onto: the highest one whose footprint its origin stands over, with its top at or
 * below the feed and within DROP_REACH of it.
 */
export function dropTarget(feed: PartInstance, parts: readonly PartInstance[]): PartInstance | null {
  return conveyingBelow(feed.position, parts, DROP_REACH, feed)
}

/**
 * The highest conveying part whose footprint a point stands over, with its top at or below the point and within
 * `reach` of it. The top is the conveying surface under the point where the part has a bed, since the footprint's top
 * is the highest point of the part: the raised end of a sloped belt, or the mast of a machine made from a model, which
 * a pick over the deck stands below.
 */
function conveyingBelow(point: readonly [number, number, number], parts: readonly PartInstance[], reach: number, feed?: PartInstance): PartInstance | null {
  const [fx, fy, fz] = point
  let best: PartInstance | null = null
  let bestTop = -Infinity
  for (const c of parts) {
    // isConveyorLike is the snap engine's set, which leaves out a flex conveyor; a declared `conveyor` block covers it
    if (c === feed || c.type !== 'part' || !(isConveyorLike(c) || getPackage(c.packageId)?.conveyor)) continue
    let fp: ReturnType<typeof partFootprint>
    try {
      fp = partFootprint(c)
    } catch {
      continue
    }
    const l = toLocalXZ(c, fx, fz)
    if (Math.abs(l.x - (fp.cx ?? 0)) > fp.hx || Math.abs(l.z - (fp.cz ?? 0)) > fp.hz) continue
    const top = conveyingSurfaceAt(c, fx, fz, fy)?.y ?? c.position[1] + fp.y1
    if (top > fy + 0.05 || fy - top > reach || top <= bestTop) continue
    best = c
    bestTop = top
  }
  return best
}

interface WorldBox {
  x0: number
  x1: number
  z0: number
  z1: number
  y0: number
  y1: number
}

/** the world box around points given in a part's frame */
function boxAround(part: PartInstance, local: readonly (readonly [number, number, number])[]): WorldBox {
  const box: WorldBox = { x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity, y0: Infinity, y1: -Infinity }
  for (const [lx, ly, lz] of local) {
    const w = toWorldXZ(part, lx, lz)
    box.x0 = Math.min(box.x0, w.x)
    box.x1 = Math.max(box.x1, w.x)
    box.z0 = Math.min(box.z0, w.z)
    box.z1 = Math.max(box.z1, w.z)
    box.y0 = Math.min(box.y0, part.position[1] + ly)
    box.y1 = Math.max(box.y1, part.position[1] + ly)
  }
  return box
}

/** a part's footprint as a world box */
function footprintBox(part: PartInstance): WorldBox | null {
  let fp: ReturnType<typeof partFootprint>
  try {
    fp = partFootprint(part)
  } catch {
    return null
  }
  const cx = fp.cx ?? 0
  const cz = fp.cz ?? 0
  return boxAround(part, [
    [cx - fp.hx, fp.y0, cz - fp.hz],
    [cx + fp.hx, fp.y0, cz - fp.hz],
    [cx - fp.hx, fp.y1, cz + fp.hz],
    [cx + fp.hx, fp.y1, cz + fp.hz],
  ])
}

/** A part's body as a world box: a machine's declared bounds, which are wider than the bed cargo crosses it on (a
 *  reject tray beside the belt is inside them), else its footprint. */
function bodyBox(part: PartInstance): WorldBox | null {
  const b = bedBodyBounds(part)
  if (!b) return footprintBox(part)
  const hx = b.length / 2
  const hz = b.width / 2
  return boxAround(part, [
    [b.centerX - hx, b.bottom, b.centerZ - hz],
    [b.centerX + hx, b.bottom, b.centerZ - hz],
    [b.centerX - hx, b.top, b.centerZ + hz],
    [b.centerX + hx, b.top, b.centerZ + hz],
  ])
}

/**
 * The volumes a sink removes cargo from: each zone of its rig at rest, sized by the part's params. A footprint is
 * not used when the rig has a zone, because a rig's declared bounds do not follow its params. A sink with no zone
 * answers its footprint.
 */
function sinkBoxes(part: PartInstance): WorldBox[] {
  const geo = part.type === 'part' ? getPackage(part.packageId)?.geometry : undefined
  const boxes: WorldBox[] = []
  if (geo?.kind === 'rig') {
    const params = part.params as RigParams
    const poses = rigWorldPoses(geo, {}, undefined, 1, params)
    for (const l of geo.links) {
      const pose = poses.get(l.name)
      if (!l.zone || !pose) continue
      const size = resolvedBoxSize(l.zone.size, l.zone.sizeParams, params)
      const corners: [number, number, number][] = []
      for (let i = 0; i < 8; i++) {
        const c = qApply(pose.quat, [((i & 1 ? 1 : -1) * size[0]) / 2, ((i & 2 ? 1 : -1) * size[1]) / 2, ((i & 4 ? 1 : -1) * size[2]) / 2])
        corners.push([c[0] + pose.pos[0], c[1] + pose.pos[1], c[2] + pose.pos[2]])
      }
      boxes.push(boxAround(part, corners))
    }
  }
  if (boxes.length > 0) return boxes
  const fp = footprintBox(part)
  return fp ? [fp] : []
}

/** a sink's volume reaches a conveying part when their boxes are within this distance in plan and in height (m) */
const SINK_REACH = 0.15

const apart = (a0: number, a1: number, b0: number, b1: number): number => Math.max(a0 - b1, b0 - a1, 0)

function reaches(a: WorldBox, b: WorldBox): boolean {
  return Math.hypot(apart(a.x0, a.x1, b.x0, b.x1), apart(a.z0, a.z1, b.z0, b.z1)) <= SINK_REACH && apart(a.y0, a.y1, b.y0, b.y1) <= SINK_REACH
}

/** boxes that share space count as overlapping past this much on every axis (m): two that only touch do not */
const SINK_OVERLAP = 0.005

function overlaps(a: WorldBox, b: WorldBox): boolean {
  const shared = (a0: number, a1: number, b0: number, b1: number): number => Math.min(a1, b1) - Math.max(a0, b0)
  return shared(a.x0, a.x1, b.x0, b.x1) > SINK_OVERLAP && shared(a.y0, a.y1, b.y0, b.y1) > SINK_OVERLAP && shared(a.z0, a.z1, b.z0, b.z1) > SINK_OVERLAP
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000 || 0

/** `<mover end> -> <socket kind>:<socket name>`, taken apart */
function readJoin(label: string | undefined): { end: 'front' | 'back'; socket: 'end' | 'flank' | 'port'; name: string } | null {
  const m = /^(front|back) -> (end|flank|port):(.+)$/.exec(label ?? '')
  return m ? { end: m[1] as 'front' | 'back', socket: m[2] as 'end' | 'flank' | 'port', name: m[3]! } : null
}

/** The line's graph for these parts. Parts that neither convey nor declare a port are left out. */
export function lineGraph(parts: readonly PartInstance[]): LineGraph {
  const all: Placed[] = []
  for (const p of parts) {
    const n = placed(p)
    if (n) all.push(n)
  }
  const joins = new Map<string, LineJoin>()
  const dead = new Map<string, LineDeadJoin>()
  const add = (j: LineJoin): void => {
    const key = `${j.from}\u0000${j.to}\u0000${j.kind}\u0000${j.port ?? ''}`
    if (!joins.has(key)) joins.set(key, j)
  }

  for (const a of all) {
    if (!a.conveyor) continue
    const p = a.part
    const pose = { position: [p.position[0], p.position[1], p.position[2]] as [number, number, number], rotationY: p.rotationY }
    // the mover ends a port took: a flank join at the same end is that same join seen from the host
    const onPort = new Set<string>()
    const flank: { b: Placed; end: 'front' | 'back'; at: [number, number, number] }[] = []
    for (const b of all) {
      // 0.5 m: an end stands off a flank by a frame wall, and a port by its `frame`
      if (a === b || Math.hypot(a.x - b.x, a.z - b.z) > a.r + b.r + 0.5) continue
      let viaPort: SnapCandidate | null = null
      let viaBed: SnapCandidate | null = null
      try {
        if (b.ported) viaPort = snapPorts(p, pose, b.part)
        if (b.conveyor) viaBed = snapConveyor(p, pose, b.part)
      } catch {
        continue
      }
      if (viaPort && staysPut(p, viaPort)) {
        const j = readJoin(viaPort.join)
        const port = j ? partPortsOf(b.part).find((w) => w.name === j.name) : undefined
        if (j && port) {
          onPort.add(j.end)
          // a port that takes cargo either way is read from the end that met it
          const out = port.flow === 'both' ? !isOutputEnd(p, j.end) : port.flow === 'out'
          add({ from: out ? b.part.id : p.id, to: out ? p.id : b.part.id, kind: 'port', port: port.name, at: [r3(port.x), r3(port.y), r3(port.z)] })
          continue
        }
      }
      if (!viaBed || viaBed.override || !staysPut(p, viaBed)) continue
      const j = readJoin(viaBed.join)
      if (!j) continue
      const at: [number, number, number] = [r3(viaBed.junction.x), r3(viaBed.junction.y), r3(viaBed.junction.z)]
      if (j.socket === 'flank') {
        flank.push({ b, end: j.end, at })
        continue
      }
      const mine = isOutputEnd(p, j.end)
      const theirs = isOutputEnd(b.part, j.name as 'front' | 'back')
      if (mine !== theirs) add({ from: mine ? p.id : b.part.id, to: mine ? b.part.id : p.id, kind: 'end', at })
      else {
        const [x, y] = p.id < b.part.id ? [p.id, b.part.id] : [b.part.id, p.id]
        dead.set(`${x}\u0000${y}`, { a: x, b: y, why: mine ? 'headOn' : 'apart', at })
      }
    }
    for (const f of flank) {
      if (onPort.has(f.end)) continue
      if (isOutputEnd(p, f.end)) add({ from: p.id, to: f.b.part.id, kind: 'merge', at: f.at })
      else add({ from: f.b.part.id, to: p.id, kind: 'divert', at: f.at })
    }
  }

  // a ported part seated in a conveyor's bed: the conveyor carries cargo onto it, or takes cargo off it
  for (const n of all) {
    if (!n.ported || n.conveyor) continue
    const host = all.find((h) => h.conveyor && standsIn(n.part, h.part))
    if (!host) continue
    const flows = new Set(partLocalPorts(n.part).map((q) => q.flow))
    const at: [number, number, number] = [r3(n.part.position[0]), r3(n.part.position[1]), r3(n.part.position[2])]
    if (flows.has('out') || flows.has('both')) add({ from: host.part.id, to: n.part.id, kind: 'carries', at })
    if (flows.has('in')) add({ from: n.part.id, to: host.part.id, kind: 'carries', at })
  }

  // a feed and the conveying part it drops onto; a sink and each conveying part its volume reaches
  const conveying = all.filter((n) => n.conveys)
  for (const n of all) {
    const at: [number, number, number] = [r3(n.part.position[0]), r3(n.part.position[1]), r3(n.part.position[2])]
    if (n.role === 'feed') {
      const onto = dropTarget(n.part, conveying.map((c) => c.part))
      if (onto) add({ from: n.part.id, to: onto.id, kind: 'feeds', at })
    } else if (n.role === 'robot') {
      const under = (p: readonly [number, number, number]): PartInstance | null => conveyingBelow(p, conveying.map((c) => c.part), GRIP_REACH)
      for (const carry of robotCarriesOf(n.part) ?? []) {
        const from = under(carry.pick)
        const to = under(carry.place)
        if (from) add({ from: from.id, to: n.part.id, kind: 'picks', at: [r3(carry.pick[0]), r3(carry.pick[1]), r3(carry.pick[2])] })
        if (to) add({ from: n.part.id, to: to.id, kind: 'places', at: [r3(carry.place[0]), r3(carry.place[1]), r3(carry.place[2])] })
      }
    } else if (n.role === 'sink') {
      // A sink is given to the parts it is closest to belonging to, in this order: the lane it stands in (a reject
      // bin on a conveyor's own deck); a lane it reaches whose machine's body holds it (a reject bin on a machine's
      // tray beside its bed, which also reaches the neighbours' lanes); a lane it reaches (the end of a lane it sits
      // just past); a body that holds it, with no lane near. A body alone comes last because a machine's declared
      // bounds can hold a whole arm or ring and reach well past its bed: a wrapper's 4.5 m bounds held the sink at
      // the end of the lane beside it.
      const boxes = sinkBoxes(n.part)
      const rank: { part: PartInstance; tier: number }[] = []
      for (const c of conveying) {
        const lane = footprintBox(c.part)
        const body = bodyBox(c.part)
        if (!lane || !body) continue
        const inLane = boxes.some((box) => overlaps(box, lane))
        const nearLane = boxes.some((box) => reaches(box, lane))
        const inBody = boxes.some((box) => overlaps(box, body))
        const tier = inLane ? 0 : nearLane && inBody ? 1 : nearLane ? 2 : inBody ? 3 : -1
        if (tier >= 0) rank.push({ part: c.part, tier })
      }
      const best = Math.min(...rank.map((x) => x.tier))
      for (const x of rank) if (x.tier === best) add({ from: x.part.id, to: n.part.id, kind: 'sinks', at })
    }
  }

  const list = [...joins.values()].sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to) || x.kind.localeCompare(y.kind))
  const fed = new Set(list.map((j) => j.to))
  const feeds = new Set(list.map((j) => j.from))
  const nodes = all
    .map((n): LineNode => {
      const p = n.part as PartInstance & { packageId: string }
      const ports = partLocalPorts(p).map((q) => q.name)
      return { id: p.id, ...(typeof p.name === 'string' && p.name !== '' ? { name: p.name } : {}), packageId: p.packageId, ...(n.role ? { role: n.role } : {}), ...(ports.length > 0 ? { ports } : {}) }
    })
    .sort((x, y) => x.id.localeCompare(y.id))
  return {
    nodes,
    joins: list,
    dead: [...dead.values()].sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b)),
    starts: nodes.filter((n) => !n.role && !fed.has(n.id)).map((n) => n.id),
    ends: nodes.filter((n) => !n.role && !feeds.has(n.id)).map((n) => n.id),
  }
}

/** The graph as lines of text, one join a line. */
export function formatLineGraph(g: LineGraph): string[] {
  const count = (role: LineRole): number => g.nodes.filter((n) => n.role === role).length
  const robots = count('robot') + count('handler')
  const out = [`line: ${g.nodes.filter((n) => !n.role).length} conveying part(s), ${count('feed')} feed(s), ${count('sink')} sink(s), ${robots > 0 ? `${robots} robot(s), ` : ''}${g.joins.length} join(s)`]
  for (const j of g.joins) out.push(`  ${j.from} -> ${j.to}  ${j.kind}${j.port ? ` ${j.port}` : ''}  at (${j.at.join(', ')})`)
  for (const d of g.dead) out.push(`  ${d.a} | ${d.b}  ${d.why === 'headOn' ? 'both discharge here' : 'both receive here'}  at (${d.at.join(', ')})`)
  if (g.nodes.length > 0) {
    out.push(`  nothing feeds: ${g.starts.join(', ') || '(none)'}`)
    out.push(`  feeds nothing: ${g.ends.join(', ') || '(none)'}`)
    const own = g.nodes.filter((n) => n.role === 'handler').map((n) => n.id)
    if (own.length > 0) out.push(`  carries cargo by its own program, which is not read: ${own.join(', ')}`)
    const loose = g.nodes.filter((n) => n.role && n.role !== 'handler' && !g.joins.some((j) => j.from === n.id || j.to === n.id)).map((n) => n.id)
    if (loose.length > 0) out.push(`  at no conveying part: ${loose.join(', ')}`)
  }
  return out
}
