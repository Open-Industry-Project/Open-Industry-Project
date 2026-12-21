import { FRAME_FLANGE_WIDTH, FRAME_WALL_THICKNESS, GUARD_CONTACT_TOLERANCE } from '../types'
import type { PartInstance } from '../types'
import type { ParamValue } from '../parts/partApi'
import { bedOf, bedView, resolveInclineRad } from '../parts/partGeometry'
import { beltProfile, type BedMergeFaces } from '../conveyor/conveyorBeds'
import { getPackage } from '../parts/partRegistry'
import { beltXToSExt, sampleBeltPathExt } from '../conveyor/beltPath'
import { memoizeLocalized } from '../memoParts'
import { rustMitreCoefficient } from '../geometry/partGeometryKernel'
import { hostGeom, moverCuts } from './guardJunctions'

/**
 * Geometry-derived snap extents (plus the extents half of the side-snap geometry pass).
 *
 * The counterpart to guardOpenings.ts: where deriveGuardOpenings *opens* a straight host's guard where a
 * neighbour's end butts its side, this remaps the butting mover's own frame rails and side guards to the host's
 * outer wall plane. Both mover kinds end on that plane:
 *
 * - A spur stops a sideGap short of the bed edge, so its rails extend to the wall plane and reach the conveyor
 *   it feeds.
 * - A straight roller or belt side-merges with its end face on the wall plane (snapFeatures seats a square T
 *   there). One butted on the bed edge instead (an older scene) overshoots by the wall thickness and retracts.
 *   Otherwise its wall/flange would pierce the host's frame at the mouth corners. A straight only retracts: a
 *   gapped one never grows.
 *
 * The host's frame never opens. Its side channel runs unbroken through the junction, as on a real line; only
 * its guards open.
 *
 * Each value is a mover-local centreline X overriding that side's leading end (facing the host). Transient,
 * never serialised; the renderer remaps the rail/guard meshes and the sim the guard colliders.
 */
export interface GuardExtents {
  /** -Z side, downstream (+X) end */
  leftFront?: number
  /** -Z side, upstream (-X) end */
  leftBack?: number
  /** +Z side, downstream (+X) end */
  rightFront?: number
  /** +Z side, upstream (-X) end */
  rightBack?: number
  /** how each overridden end is cut (the junction's shared mitre), absent when none is */
  mitres?: GuardMitres
  /**
   * How each overridden end's frame rail is cut to fit the host's frame, which stays whole (the host frame never
   * opens). Same `x` as the extents row and the same `d` (from the guard line, `inner`), but a different `c`: not a
   * mitre, the host's own wall plane across the rail. So the rail's wall (d -0.01..0) ends on the host frame's outer
   * wall face and its top flange (d 0..0.02) on the host flange's outer edge, which is that plane moved
   * FRAME_FLANGE_WIDTH out: {@link railFlangeOffset} further into the piece. Present for every end that has an
   * extents value, square T included (c 0, where only the flange steps back). Visual only.
   */
  railCuts?: GuardMitres
}

/**
 * A mitred guard end. Two guards meeting at a junction corner cannot both end square without one running through
 * the other. The corner is where their inner faces meet, and everything outboard of that (the 5 mm sheet, the
 * 20-25 mm top return) crosses the other guard's band at the junction angle. That shows as the spur's end sticking
 * through the host's guard, worst at shallow angles. So both guards are cut on one plane, the bisector of the
 * angle between them. The corner closes like a picture frame at any splay and neither reaches the other's side.
 *
 * `x` is the end at the guard's inner face (the same X the opening / extents row carries), in the guard's own frame;
 * at outward distance `d` from that face the end sits `c * d` further back into the piece. So `c` is cot(phi/2), phi
 * being the angle between the two guards: 1 for a square T, ~1.7 for a 60 degree spur's acute corner, ~0.58 for its
 * obtuse one. Visual only: the colliders keep their square ends, and cargo only ever meets the inner faces, which
 * already meet exactly at `x`.
 */
export interface GuardMitre {
  x: number
  c: number
}

/** a part's mitred guard ends per side, plus `inner`: |local Z| of its guards' inner face (where `d` is 0) */
export interface GuardMitres {
  left: GuardMitre[]
  right: GuardMitre[]
  inner: number
}

/** cot(phi/2) of the angle between two plan unit vectors - the mitre coefficient of {@link GuardMitre} */
export function mitreCoefficient(ax: number, az: number, bx: number, bz: number): number {
  return rustMitreCoefficient(ax, az, bx, bz)
}

/** the mitre cut on `side` at `x` (within 1 mm), else 0 - how every consumer asks about a piece's end */
export function mitreAt(mitres: GuardMitres | undefined, side: 'left' | 'right', x: number): number {
  if (!mitres) return 0
  for (const m of mitres[side]) if (Math.abs(m.x - x) < 1e-3) return m.c
  return 0
}

/** the cut on `side` at `x` (within 1 mm), or null where there is none: unlike {@link mitreAt}, for cuts whose `c`
 *  may be 0 and still mean something (a rail's square cope still steps its flange back) */
export function cutAt(cuts: GuardMitres | undefined, side: 'left' | 'right', x: number): number | null {
  if (!cuts) return null
  for (const m of cuts[side]) if (Math.abs(m.x - x) < 1e-3) return m.c
  return null
}

/** how much further into the piece a rail's flange ends than its wall under the rail cut `c`: the host flange's outer
 *  edge is its wall plane moved FRAME_FLANGE_WIDTH out, measured along a rail crossing it at slope c */
export function railFlangeOffset(c: number): number {
  return FRAME_FLANGE_WIDTH * Math.hypot(1, c)
}

/** ascending x per side, so a part's cuts don't depend on the order its neighbours were visited in (the incremental
 *  resolver hands them over in a different order than a full pass) */
export function sortCuts(m: GuardMitres): GuardMitres {
  const byX = (a: GuardMitre, b: GuardMitre) => a.x - b.x
  return { left: [...m.left].sort(byX), right: [...m.right].sort(byX), inner: m.inner }
}

/** stable text for change detection */
export function mitresKey(m: GuardMitres | undefined): string {
  if (!m) return ''
  const row = (r: GuardMitre[]) => r.map((e) => `${e.x.toFixed(4)}:${e.c.toFixed(4)}`).join(',')
  return `${row(m.left)}/${row(m.right)}`
}

/**
 * Mitre rows [x, c, side ±1] for a drawn part's `guardMitres` param (the host-fed opt-in, like guardOpenings):
 * one per mitred end across its openings and its extents. Its geometry() cuts each guard piece whose end lands on a
 * row's `x`, in the part's own plan X (a belt matches its piece ends' plan X, not their arc length).
 */
export function guardMitreRows(...sources: (GuardMitres | undefined)[]): number[][] {
  const rows: number[][] = []
  for (const m of sources) {
    if (!m) continue
    for (const e of m.left) rows.push([e.x, e.c, -1])
    for (const e of m.right) rows.push([e.x, e.c, 1])
  }
  return rows
}

/**
 * Inclined beds. Both junction resolvers measure in plan (toLocalXZ), but an inclined straight rig (tiltDeg)
 * lays its guards and rails along its slope, pivoting about the bed centre (rigWorldPoses' inclineRad). Its
 * consumers (the rig guard splitter, the sim's rig bodies) read openings and extents as distances along that
 * slope. A point `d` along the bed sits `d * cos` out in plan, so plan values are divided by {@link guardSlope}
 * on their way out. Without that division, a spur meeting a 20 degree roller 1.2 m from its centre gets its
 * opening ~7 cm off the mouth.
 */
export function guardSlope(part: PartInstance): number {
  return Math.cos(resolveInclineRad(part)) // 1 for anything that doesn't incline
}

/**
 * Height of `host`'s running surface at a plan local X: a belt's path (it may climb), an inclined bed's slope,
 * else the deck plane at the part origin. The junction height gate compares a mover's end against it.
 */
export function hostSurfaceY(host: PartInstance, planX: number): number {
  const belt = bedView(host, 'path')
  if (belt) {
    const { path } = beltProfile(belt)
    return host.position[1] + sampleBeltPathExt(path, beltXToSExt(path, planX)).y
  }
  return host.position[1] + planX * Math.tan(resolveInclineRad(host))
}

/** a mover's local face geometry: a spur's rails extend to the host's wall plane, a straight's or a belt's retract
 *  to it (the bed's {@link BedMergeFaces}) */
type MoverShape = BedMergeFaces

/** any snap-extent-capable mover: a spur, a straight or a belt */
function moverShapeOf(part: PartInstance): MoverShape | null {
  return bedOf(part)?.mergeFaces(part) ?? null
}

/**
 * Snap extents for `mover` from every straight host whose side it butts. `mover`
 * must be a spur belt/roller conveyor (rails extend to the host wall plane) or a
 * straight conveyor (rails retract to it); other types return {}. Hosts are limited
 * to straight roller/belt conveyors (the same family deriveGuardOpenings opens),
 * so the opening and the extent are produced for the same junction.
 */
export function deriveGuardExtents(mover: PartInstance, others: readonly PartInstance[]): GuardExtents {
  const result: GuardExtents = {}
  const shape = moverShapeOf(mover)
  if (!shape) return result
  const mitres: GuardMitres = { left: [], right: [], inner: shape.width / 2 + FRAME_WALL_THICKNESS }
  const railCuts: GuardMitres = { left: [], right: [], inner: mitres.inner }

  for (const host of others) {
    if (host.id === mover.id) continue
    for (const cut of moverCuts(mover, host)) {
      if (cut.kind !== 'rail') continue
      const { side, x, mitre, cope } = cut
      const key = `${side}${cut.front ? 'Front' : 'Back'}` as const
      result[key] = x
      if (mitre > 0) mitres[side].push({ x, c: mitre })
      railCuts[side].push({ x, c: cope })
    }
  }
  if (mitres.left.length > 0 || mitres.right.length > 0) result.mitres = sortCuts(mitres)
  if (railCuts.left.length > 0 || railCuts.right.length > 0) result.railCuts = sortCuts(railCuts)
  return result
}

function hasExtents(e: GuardExtents): boolean {
  return (
    e.leftFront !== undefined ||
    e.leftBack !== undefined ||
    e.rightFront !== undefined ||
    e.rightBack !== undefined
  )
}

/**
 * Per-mover snap-extent map for a whole scene, keyed by part id. Only extent-capable movers - SDK
 * spur-view parts (extend) and straight conveyors (retract) - with at least one derived extent appear.
 *
 * Memoized per mover on the identity of that mover and of the hosts the broad phase handed it
 * (memoParts.ts `memoizeLocalized`): dragging one part re-derives only the movers whose host set
 * actually moved, instead of the whole scene once per frame.
 */
export const computeSceneExtents = memoizeLocalized<GuardExtents>({
  isTarget: (p) => moverShapeOf(p) !== null,
  isInfluencer: (p) => hostGeom(p) !== null,
  tolerance: GUARD_CONTACT_TOLERANCE,
  derive: (part, near) => {
    const e = deriveGuardExtents(part, near)
    return hasExtents(e) ? e : undefined
  },
})


/**
 * Fold host-derived snap extents into an extent-capable mover's params as `guardExtents` rows, the extents
 * counterpart of the neighbour-opening fold (sdkPart's withNeighborOpenings). Rows are [side ±1, backX m, frontX m]
 * in the part's own local X, one per side with at least one overridden end. The other end keeps the part's own
 * face X (the spur's sheared face, a straight's ±length/2, a belt's drum-overhang face). A no-op unless the part
 * is an extent-capable mover and declares a `guardExtents` param (the opt-in convention). geometry() stays
 * world-unaware: the host resolves the neighbours and passes the result in as data. Shared by the renderer
 * (rail/guard meshes) and the sim (guard colliders) so the visible junction and the collision walls always agree.
 */
export function withSnapExtents(
  part: PartInstance,
  params: Record<string, ParamValue>,
  extents: GuardExtents | undefined,
): Record<string, ParamValue> {
  if (!extents || !hasExtents(extents) || part.type !== 'part') return params
  const shape = moverShapeOf(part)
  if (!shape || !getPackage(part.packageId)?.params.guardExtents) return params
  const rows: number[][] = []
  for (const side of [-1, 1] as const) {
    const f = side < 0 ? extents.leftFront : extents.rightFront
    const b = side < 0 ? extents.leftBack : extents.rightBack
    if (f === undefined && b === undefined) continue
    const z = side * (shape.width / 2)
    rows.push([side, b ?? shape.faceX(-1, z), f ?? shape.faceX(1, z)])
  }
  if (rows.length === 0) return params
  return { ...params, guardExtents: rows as unknown as ParamValue }
}

/** stable key for change detection between renders (positions drift continuously during a drag) */
export function extentsKey(e: GuardExtents | undefined): string {
  if (!e) return ''
  return JSON.stringify([e.leftBack ?? null, e.leftFront ?? null, e.rightBack ?? null, e.rightFront ?? null]) + mitresKey(e.mitres) + '|' + mitresKey(e.railCuts)
}
