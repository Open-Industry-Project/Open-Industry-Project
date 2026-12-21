// Checks of a rig's conveying decks, for check-part. Each is a mistake an imported model makes, and
// none stops the part loading.
//
// A solid in a conveying lane that cargo riding the deck runs into, so the run looks like a jam: a machine body boxed
// a centimetre taller than its belt, a box drawn round a curved rail that reaches across the lane the rail only
// edges, a beam hung lower than the cargo is tall, guides closer together than the cargo is wide. It is judged
// against the size of the cargo the part is made for, and a turntable's deck with the frame that turns with it. A
// solid that stops just under the deck top and reaches past the deck's edge is reported too: cargo coming on from a neighbour
// dips as it crosses the seam and catches on the solid's end.
//
// Decks that are not where the part's declared straight bed is: neighbours snap to the bed, not to the decks.
//
// A port no conveying link reaches at any pose the rig's joints can take: a neighbour seated there gets no cargo.

import type { RigGeometry, RigJoint, RigLink } from '../parts/partPackage'
import { rustClipBox, rustLaneSolids, type RustLaneDeckInput, type RustLanePortInput, type RustLaneSolidInput } from '../geometry/partGeometryLayout'
import { linkHalfExtents, qApply, rigWorldPoses, type LinkPose, type RigParams, type Vec3 } from './rigPose'
import { rigLinkEmitsBody } from './rigLinkBody'

export interface LaneObstruction {
  /** the solid link */
  link: string
  /** the conveying link it stands in */
  deck: string
  /** the deck's top, in part space (m) */
  surfaceY: number
  /** the solid's top, in part space (m) */
  topY: number
  /** how far the solid reaches into the deck in plan, on the shorter of the two axes (m) */
  inset: number
  /** set when the solid stops under the deck top: how far it reaches past the deck's end in plan, negative when it stops that short of it (m) */
  past?: number
  /** set when the solid hangs over the deck: the gap between the deck's top and the solid's underside (m) */
  hang?: number
  /** set for a wall from one side of the lane: the width of lane it leaves, less any wall from the other side beside it (m) */
  free?: number
}

export interface Box {
  min: Vec3
  max: Vec3
}

function grow(min: Vec3, max: Vec3, p: Vec3): void {
  min[0] = Math.min(min[0], p[0])
  min[1] = Math.min(min[1], p[1])
  min[2] = Math.min(min[2], p[2])
  max[0] = Math.max(max[0], p[0])
  max[1] = Math.max(max[1], p[1])
  max[2] = Math.max(max[2], p[2])
}

function worldBox(half: Vec3, pose: LinkPose): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < 8; i++) {
    const c = qApply(pose.quat, [i & 1 ? half[0] : -half[0], i & 2 ? half[1] : -half[1], i & 4 ? half[2] : -half[2]])
    grow(min, max, [c[0] + pose.pos[0], c[1] + pose.pos[1], c[2] + pose.pos[2]])
  }
  return { min, max }
}

export interface RestDeck {
  /** the conveying link */
  name: string
  /** its box at rest, in part space (m) */
  box: Box
}

/** which links a joint moves: the joint's own link and everything under it */
export function movedBy(geo: RigGeometry): (l: RigLink) => boolean {
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const jointed = new Set(geo.joints.map((j) => j.link))
  return (l) => {
    for (let at: RigLink | undefined = l, n = 0; at && n <= geo.links.length; at = at.parent ? byName.get(at.parent) : undefined, n++) {
      if (jointed.has(at.name)) return true
    }
    return false
  }
}

/** The joints that carry a link, named by the links they drive from the root down: '' for a fixed link. Two links
 *  with the same key move together. */
function carriedBy(geo: RigGeometry): (l: RigLink) => string {
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const jointed = new Set(geo.joints.map((j) => j.link))
  return (l) => {
    const chain: string[] = []
    for (let at: RigLink | undefined = l, n = 0; at && n <= geo.links.length; at = at.parent ? byName.get(at.parent) : undefined, n++) {
      if (jointed.has(at.name)) chain.unshift(at.name)
    }
    return chain.join('/')
  }
}

/** A rig's fixed, level decks at rest: each `conveys` box link that lies flat, is not arrayed and no joint moves. */
export function restDecks(geo: RigGeometry, params: RigParams, poses = rigWorldPoses(geo, {}, undefined, 1, params)): RestDeck[] {
  const moves = movedBy(geo)
  const decks: RestDeck[] = []
  for (const l of geo.links) {
    const pose = poses.get(l.name)
    if (!l.conveys || l.array || l.shape.kind !== 'box' || !pose || moves(l)) continue
    // a deck stood on its edge or tilted has no level top to stand above
    if (qApply(pose.quat, [0, 1, 0])[1] < 0.999) continue
    decks.push({ name: l.name, box: worldBox(linkHalfExtents(l, params), pose) })
  }
  return decks
}

export interface PortOffDeck {
  /** the port's name */
  port: string
  /** the conveying link nearest the port */
  deck: string
  /** how far the port is from that link's edge in plan (m); 0 when it is over the link */
  gap: number
  /** the port's height above the link's top (m, negative below) */
  rise: number
}

/** revolute joints are tried at least every this many radians across their limits */
const TURN_STEP = Math.PI / 8
/** prismatic joints are tried at this many evenly spaced points across their limits, the ends included */
const SLIDE_STEPS = 5
/** with more driving joints than this, each is swept alone with the others at rest, and all at each end together */
const GRID_JOINTS = 2

/** The values one joint is tried at: its ends, its rest (0 when inside the limits) and evenly between. */
function jointStops(j: RigJoint): number[] {
  const lo = Math.min(j.min, j.max)
  const hi = Math.max(j.min, j.max)
  if (!(hi > lo)) return [lo]
  const n = j.type === 'revolute' ? Math.max(1, Math.ceil((hi - lo) / TURN_STEP)) : SLIDE_STEPS - 1
  const out = Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n)
  if (lo < 0 && hi > 0) out.push(0)
  return out
}

/**
 * The joint values to judge the links `under` at: every pose the joints that carry them can take, sampled. Only the
 * joints that move one of those links count, and a follower (`mimic`) takes its leader's value through the pose
 * resolver, so it is not swept itself. With no such joint the one answer is the rest pose.
 */
export function jointPoseSamples(geo: RigGeometry, under: (l: RigLink) => boolean): Record<string, number>[] {
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const carriers = new Set<string>()
  for (const l of geo.links) {
    if (!under(l)) continue
    for (let at: RigLink | undefined = l, n = 0; at && n <= geo.links.length; at = at.parent ? byName.get(at.parent) : undefined, n++) carriers.add(at.name)
  }
  const driving = geo.joints.filter((j) => !j.mimic && carriers.has(j.link))
  if (driving.length === 0) return [{}]
  const stops = driving.map(jointStops)
  if (driving.length <= GRID_JOINTS) {
    let grid: Record<string, number>[] = [{}]
    driving.forEach((j, k) => (grid = grid.flatMap((g) => stops[k]!.map((v) => ({ ...g, [j.name]: v })))))
    return grid
  }
  const out: Record<string, number>[] = [{}]
  driving.forEach((j, k) => {
    for (const v of stops[k]!) out.push({ [j.name]: v })
  })
  out.push(Object.fromEntries(driving.map((j) => [j.name, Math.min(j.min, j.max)])), Object.fromEntries(driving.map((j) => [j.name, Math.max(j.min, j.max)])))
  return out
}

/**
 * The ports cargo cannot reach: each point more than 2 cm in plan, or 5 cm in height, from every level conveying
 * box of the rig at every pose its joints can take (a turntable's deck reaches its side ports turned, a lift's at the
 * top of its travel). The nearest miss is the one reported. Empty when the rig has no conveying box, because its
 * surface is then made some other way.
 */
export function portsOffDeck(geo: RigGeometry, params: RigParams, ports: readonly { name: string; at: readonly [number, number, number] }[]): PortOffDeck[] {
  const off: PortOffDeck[] = []
  const conveying = geo.links.filter((l) => l.conveys && !l.array && l.shape.kind === 'box')
  if (conveying.length === 0 || ports.length === 0) return off
  const best = new Map<string, PortOffDeck>()
  const reached = new Set<string>()
  for (const values of jointPoseSamples(geo, (l) => conveying.includes(l))) {
    const poses = rigWorldPoses(geo, values, undefined, 1, params)
    for (const l of conveying) {
      const pose = poses.get(l.name)
      if (!pose || qApply(pose.quat, [0, 1, 0])[1] < 0.999) continue
      const box = worldBox(linkHalfExtents(l, params), pose)
      for (const p of ports) {
        if (reached.has(p.name)) continue
        const [x, y, z] = p.at
        const gap = Math.hypot(Math.max(box.min[0] - x, 0, x - box.max[0]), Math.max(box.min[2] - z, 0, z - box.max[2]))
        const rise = y - box.max[1]
        if (gap <= 0.02 && Math.abs(rise) <= 0.05) {
          reached.add(p.name)
          continue
        }
        const was = best.get(p.name)
        if (!was || gap + Math.abs(rise) < was.gap + Math.abs(was.rise)) best.set(p.name, { port: p.name, deck: l.name, gap, rise })
      }
    }
  }
  for (const p of ports) {
    const miss = best.get(p.name)
    if (!reached.has(p.name) && miss) off.push(miss)
  }
  return off
}

export interface BedMisfit {
  /** what to add to every top-level link's offset so the decks sit where the bed is (m) */
  shift: Vec3
  /** the decks' length along X and width along Z, taken together (m) */
  length: number
  width: number
  /** true when the decks are not where a bed centred on the origin, with its top at y = 0, expects them */
  offCentre: boolean
  /** true when the decks' length differs from the bed's */
  wrongLength: boolean
}

/**
 * How a rig's fixed decks sit against a straight bed of `length`, or null when they fit or the rig has none.
 * A straight bed is centred on the part's origin with its surface at y = 0, and neighbours butt its two ends. A
 * model that keeps its own origin (the floor under one end) has its decks somewhere else, so a neighbour snaps to
 * a point the cargo never reaches.
 */
export function straightBedMisfit(geo: RigGeometry, params: RigParams, length: number): BedMisfit | null {
  const decks = restDecks(geo, params)
  if (decks.length === 0) return null
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const d of decks) {
    grow(min, max, d.box.min)
    grow(min, max, d.box.max)
  }
  const TOL = 0.01
  const shift: Vec3 = [-(min[0] + max[0]) / 2, -max[1], -(min[2] + max[2]) / 2]
  const offCentre = shift.some((v) => Math.abs(v) > TOL)
  const wrongLength = Math.abs(max[0] - min[0] - length) > 2 * TOL
  if (!offCentre && !wrongLength) return null
  return { shift, length: max[0] - min[0], width: max[2] - min[2], offCentre, wrongLength }
}

/** A port as the lane check reads it, in part space: where cargo crosses, the way it leaves in plan ([x, z]) and the
 *  width of the conveying face there (m, default 0.5 as PartPort's). */
export interface LanePort {
  at: readonly [number, number, number]
  out: readonly [number, number]
  width?: number
}

/** a deck tilted further than this from level (its local up from world up) has no top cargo rides on */
const STEEP = Math.cos(Math.PI / 4)

/**
 * The box along the axes that holds the part of a turned box (half size, pose, in the frame of `region`) inside
 * `region`, or null when the two do not overlap.
 */
export function clipBox(half: Vec3, pose: LinkPose, region: Box): Box | null {
  return rustClipBox(half, pose.pos, pose.quat, region.min, region.max)
}

/**
 * The solids of a rig that stand in a conveying lane at rest, at these params, for cargo of `load`'s size.
 */
export function laneObstructions(geo: RigGeometry, params: RigParams, ports: readonly LanePort[] = [], load?: LaneLoad): LaneObstruction[] {
  return laneSolids(geo, params, ports, load).filter((s) => !s.wall)
}

/** the size of the cargo a lane is judged for: across the way it runs, and its height (m) */
export interface LaneLoad {
  width: number
  height: number
}

export interface LaneSolid extends LaneObstruction {
  /** a wall from one side of the lane that leaves the load room, which {@link laneObstructions} passes */
  wall?: boolean
}

/** What {@link laneObstructions} reports, and the walls it passes, each solid once. */
export function laneSolids(geo: RigGeometry, params: RigParams, ports: readonly LanePort[] = [], load?: LaneLoad): LaneSolid[] {
  const poses = rigWorldPoses(geo, {}, undefined, 1, params)
  const carrierOf = carriedBy(geo)
  const carrierIds = new Map<string, number>()
  const carrierIdOf = (key: string): number => {
    let id = carrierIds.get(key)
    if (id === undefined) {
      id = carrierIds.size
      carrierIds.set(key, id)
    }
    return id
  }
  const deckNames: string[] = []
  const decks: RustLaneDeckInput[] = []
  for (const l of geo.links) {
    const pose = poses.get(l.name)
    if (!l.conveys || l.array || l.shape.kind !== 'box' || !pose) continue
    const up = qApply(pose.quat, [0, 1, 0])[1]
    if (up < STEEP) continue
    const id = deckNames.length
    deckNames.push(l.name)
    decks.push({
      id,
      pos: pose.pos,
      quat: pose.quat,
      half: linkHalfExtents(l, params),
      level: up >= 0.999,
      carrierId: carrierIdOf(carrierOf(l)),
    })
  }
  if (decks.length === 0) return []
  const solidNames: string[] = []
  const solids: RustLaneSolidInput[] = []
  for (const l of geo.links) {
    const pose = poses.get(l.name)
    if (!pose || l.conveys || l.array || l.sideGuard || l.sideRail || !rigLinkEmitsBody(l, params)) continue
    const id = solidNames.length
    solidNames.push(l.name)
    solids.push({
      id,
      pos: pose.pos,
      quat: pose.quat,
      half: linkHalfExtents(l, params),
      carrierId: carrierIdOf(carrierOf(l)),
    })
  }
  const portInputs: RustLanePortInput[] = ports.map((p) => ({
    at: p.at,
    out: p.out,
    width: p.width ?? 0.5,
  }))
  return rustLaneSolids(decks, solids, portInputs, load).map((r) => ({
    link: solidNames[r.solidId]!,
    deck: deckNames[r.deckId]!,
    surfaceY: r.surfaceY,
    topY: r.topY,
    inset: r.inset,
    ...(r.past !== undefined ? { past: r.past } : {}),
    ...(r.hang !== undefined ? { hang: r.hang } : {}),
    ...(r.free !== undefined ? { free: r.free } : {}),
    ...(r.wall ? { wall: true } : {}),
  }))
}
