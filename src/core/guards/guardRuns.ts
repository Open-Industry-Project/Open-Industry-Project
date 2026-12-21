import type { PartInstance } from '../types'
import type { RigLink } from '../parts/partPackage'
import type { ParamValue } from '../parts/partApi'
import { getPackage } from '../parts/partRegistry'
import { resolvePartParams } from '../parts/partScript'
import { partQuat } from '../frame'
import { rigGuardWallLink, rigHasGuardWall } from '../rig/rigGuards'
import { bedOf, rigInclineRad } from '../parts/partGeometry'
import { beltGuardWalls } from './beltGuards'
import { curvedGuardWalls } from './curvedGuards'
import { functionStaticWalls } from './functionGuards'
import { sweptGuardWalls } from './sweptGuards'
import { qApply, qMul, rigWorldPoses, linkHalfExtents } from '../rig/rigPose'
import type { Quat, RigParams, Vec3 } from '../rig/rigPose'
import { guardColliderCrossSection } from '../geometry/collisionShapes'
import { rustMergeGuardRuns } from '../geometry/partGeometryKernel'
import { isOpener, keptSegments, rigGuardSide } from './guardOpenings'
import type { GuardOpenings, Range } from './guardOpenings'
import { computeSceneOpenings } from './guardOpenings'
import { computeSceneExtents } from './guardExtents'
import type { GuardExtents } from './guardExtents'
import { memoizeByParticipants } from '../memoParts'

/**
 * Guard-run merging: side guards that butt end to end are built as one collider.
 *
 * A side guard is built as one collider per part per side. Two conveyors butted end-to-end therefore present
 * cargo with two separate guard bodies meeting at the seam. Cargo squared against the wall by roller skew rides the upstream guard, then hits the
 * downstream guard's leading edge and is kicked ~35 mm off the wall. It recovers only if something keeps pressing
 * the cargo back, so a skewed -> skewed seam hides it and a skewed -> straight seam leaves it permanent.
 *
 * So there is no seam: collinear, coplanar, equal-cross-section guard spans that touch end-to-end are emitted
 * as one longer box by a single owner part (lowest id, deterministic), and suppressed on every other member.
 *
 * Why span overrides rather than world geometry: this resolver returns spans in each part's own local
 * centreline X, the frame `openings` and `extents` already use. The builder computes the box pose, orientation,
 * incline tilt and cross-section the same way for merged and unmerged guards and only takes a different span
 * list. Nothing about guard placement is recomputed here, so a merged guard cannot drift from an unmerged one.
 * Both sides call the same keptSegments(), so the split logic has exactly one implementation.
 */

/**
 * Per-part guard span overrides, keyed by wall. A wall present here replaces the spans the builder would
 * otherwise emit for it: the run owner carries the union of every member's spans (measured in the owner
 * wall's own local X, so it reaches past its own bed ends), and every non-owner member carries an empty list.
 *
 * Keyed rather than sided because a belt contributes many walls per side (one per guard chord - runs, bends,
 * pulley-wrap stubs), so `left`/`right` cannot address them. Keys come from the same enumeration the builder
 * walks (`rig:<linkName>` from buildRigBodies, `belt:<side>:<index>` from beltGuardWalls), which is why both
 * sides must read walls from one shared function.
 */
export interface GuardRun {
  walls: Record<string, Range[]>
}

type Side = 'left' | 'right'

/** one part's contribution to a wall: its solid spans plus the world-space frame they live in */
export interface WallSpan {
  partId: string
  side: Side
  /** identifies this wall to the builder that will emit it */
  key: string
  /** world origin of the wall box (its centre) and its orientation */
  origin: Vec3
  quat: Quat
  /** unit world direction of the wall's local +X (the length axis) */
  axis: Vec3
  /** half height / half thickness - merging requires these to match */
  hy: number
  hz: number
  /** solid spans in this wall's own local X, centred on `origin` */
  spans: Range[]
}

/** World-space guard collision spans after openings and snap extents.
 * The run resolver may join these with a neighbouring wall. */
export function wallSpansOf(part: PartInstance, openings?: GuardOpenings, extents?: GuardExtents): WallSpan[] {
  if (part.type !== 'part') return []
  const pkg = getPackage(part.packageId)
  if (!pkg) return []
  if (pkg.geometry.kind !== 'rig') {
    // Which enumeration a drawn part's guards come from is the bed family's answer, the same one the sim's
    // builder switches on (core/conveyor/conveyorBeds.ts BedGuardSource, sim/world.ts addSdkPart). Reading it
    // here rather than carrying a second `if` over the bed kind is what keeps the two walking one list: the
    // merge is keyed by wall, so a bed the builder enumerates one way and this resolver another would address
    // different boxes. A part with no bed (an inert or purely-conveying drawn part) contributes no spans.
    const out: WallSpan[] = []
    const source = bedOf(part)?.guardWalls
    if (source === 'belt') {
      // one wall per guard chord. Collinear chords are already collapsed in the enumeration, so what arrives
      // here is one wall per straight line, the granularity the cross-part merge works at.
      for (const w of beltGuardWalls(part, pkg, openings, extents)) {
        const quat: Quat = w.quat
        out.push({
          partId: part.id,
          side: w.side === -1 ? 'left' : 'right',
          key: w.key,
          origin: w.pos,
          quat,
          axis: qApply(quat, [1, 0, 0]),
          hy: w.hy,
          hz: w.hz,
          spans: [[-w.halfLen, w.halfLen]],
        })
      }
    } else if (source === 'curve') {
      // chord walls + straight tangent stubs. Only the stubs are straight, so only they can pair with a butted
      // neighbour. The chords turn and sameWall's parallel test drops them, with no special case.
      for (const w of curvedGuardWalls(part)) {
        out.push({
          partId: part.id,
          side: w.side === -1 ? 'left' : 'right',
          key: w.key,
          origin: w.pos,
          quat: w.quat,
          axis: qApply(w.quat, [1, 0, 0]),
          hy: w.hy,
          hz: w.hz,
          spans: [[-w.halfLen, w.halfLen]],
        })
      }
    } else if (source === 'sweep') {
      // one wall per deck wedge, around the swept centreline. A curved row's walls turn, so sameWall's parallel
      // test drops them; a straight row's can butt a neighbour like any other straight guard.
      for (const w of sweptGuardWalls(part)) {
        out.push({
          partId: part.id,
          side: w.side === -1 ? 'left' : 'right',
          key: w.key,
          origin: w.pos,
          quat: w.quat,
          axis: qApply(w.quat, [1, 0, 0]),
          hy: w.hy,
          hz: w.hz,
          spans: [[-w.halfLen, w.halfLen]],
        })
      }
    } else if (source === 'authoredMerging') {
      // guards the part drew itself, as coarse `collision:'box'` boxes. Only the bed whose builder call takes a
      // merge run says `authoredMerging`: that call folds the same `extents` and `openings` in, so both sides
      // derive the wall list from identical params and the keys address the same boxes. A bed that says plain
      // `authored` gets no run, so admitting it here would desync. Only sideGuard boxes merge: a rail or frame
      // submesh is a different wall with a different cross-section, and merging across roles would silently
      // reshape one into the other.
      const pq = partQuat(part)
      for (const w of functionStaticWalls(part, pkg, extents, openings)) {
        if (!w.sideGuard) continue
        const d = qApply(pq, [w.localCx, w.localCy, w.localCz])
        out.push({
          partId: part.id,
          side: w.sideGuard,
          key: w.key,
          origin: [part.position[0] + d[0], part.position[1] + d[1], part.position[2] + d[2]],
          quat: pq,
          axis: qApply(pq, [1, 0, 0]),
          hy: w.hy,
          hz: w.hz,
          spans: [[-w.hx, w.hx]],
        })
      }
    }
    return out
  }
  // A rig with no guard link can never join a run, so return before the forward kinematics below. Most rigs
  // are this case (platforms, stairs, robots, gantries), and FK over their 28-37 links on every scene edit is
  // wasted work. Same predicate `participates()` uses, so the two can't drift.
  if (!rigHasGuardWall(pkg)) return []
  const geo = pkg.geometry
  const params = part.params as RigParams
  const scale = typeof part.params.scale === 'number' && part.params.scale > 0 ? part.params.scale : 1
  const inclineRad = rigInclineRad(geo, part.params as unknown as Record<string, unknown>)
  const poses = rigWorldPoses(geo, {}, undefined, scale, params, inclineRad)
  const pq = partQuat(part)
  // the resolved params (defaults folded in) - what buildRigBodies gates its showParam skip on. Reading the
  // raw instance params here would count a default-off guard as a wall the builder never emits.
  const resolved = resolvePartParams(pkg.params, part.params as Record<string, ParamValue>)
  const out: WallSpan[] = []
  for (const link of geo.links as RigLink[]) {
    // One shared rule for which links are mergeable guard walls (core/rig/rigGuards.ts), so the resolver and
    // buildRigBodies can't disagree about what exists. Only a sideGuard: a sideRail carries
    // GROUND_FRICTION and is admitted to the conveyor ghost gates, where a guard is friction 0 and
    // is not. Merging across roles would silently reclassify one into the other.
    if (!rigGuardWallLink(link, resolved)) continue
    const side = rigGuardSide(link)!
    const lp = poses.get(link.name)
    if (!lp) continue
    const he = linkHalfExtents(link, params)
    const backX = (side === 'left' ? extents?.leftBack : extents?.rightBack) ?? -he[0]
    const frontX = (side === 'left' ? extents?.leftFront : extents?.rightFront) ?? he[0]
    const open = (side === 'left' ? openings?.left : openings?.right) ?? []
    const spans = keptSegments(backX, frontX, open)
    if (spans.length === 0) continue
    // world pose of the link - the composition buildRigBodies performs (composeRigLink)
    const wp = qApply(pq, lp.pos)
    const quat = qMul(pq, lp.quat)
    // Same guard-collider normalization buildRigBodies applies (core/geometry/collisionShapes.ts): the resolver must
    // match walls on the cross-section the body will have, not the authored visual one, or a roller would
    // never pair with a belt whose collider it is about to become identical to.
    const gx = guardColliderCrossSection(he[2])
    const dz = qApply(quat, [0, 0, (side === 'left' ? -1 : 1) * gx.outwardShift])
    const origin: Vec3 = [part.position[0] + wp[0] + dz[0], part.position[1] + wp[1] + dz[1], part.position[2] + wp[2] + dz[2]]
    out.push({ partId: part.id, side, key: `rig:${link.name}`, origin, quat, axis: qApply(quat, [1, 0, 0]), hy: he[1], hz: gx.hz, spans })
  }
  return out
}

/**
 * Every part whose move can change a guard run. Must cover everything computeGuardRunsUncached reads, or that
 * part's move never invalidates the memo and the merge silently goes stale on a live edit.
 *
 * Two groups, and the second is easy to forget: the wall sources wallSpansOf draws from, plus every part that
 * can change a source's openings or extents. The resolver runs computeSceneOpenings/computeSceneExtents
 * itself, so an opener (a butting conveyor, a guard-mounted diverter) changes a host's spans without being a
 * wall source at all. `isOpener` covers the openers, the hosts and the extent-capable movers in one predicate.
 *
 * A rig is admitted only when it can actually contribute a wall (or is an opener). 21 of the 22 rigs in
 * examples/parts declare no guard link. Admitting them all would make dragging a platform re-resolve the
 * whole scene: measured 1.8 ms/frame at 400 conveyors for an edit whose correct answer is "nothing changed".
 */
function participates(p: PartInstance): boolean {
  if (p.type !== 'part') return false
  const pkg = getPackage(p.packageId)
  if (!pkg) return false
  if (pkg.geometry.kind === 'rig') return rigHasGuardWall(pkg) || isOpener(p)
  const kind = bedOf(p)?.kind
  return kind === 'path' || kind === 'arc' || kind === 'spur' || isOpener(p)
}

export const computeGuardRuns = memoizeByParticipants(participates, computeGuardRunsUncached)

function computeGuardRunsUncached(parts: readonly PartInstance[]): Map<string, GuardRun> {
  const result = new Map<string, GuardRun>()
  const openings = computeSceneOpenings(parts)
  const extents = computeSceneExtents(parts)
  const walls: WallSpan[] = []
  for (const p of parts) {
    for (const w of wallSpansOf(p, openings.get(p.id), extents.get(p.id))) walls.push(w)
  }
  if (walls.length < 2) return result

  // Rank partIds in JS code-unit order so Rust picks the exact same deterministic lowest-id owner.
  const ids = Array.from(new Set(walls.map((w) => w.partId))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const rankOf = new Map<string, number>()
  for (let i = 0; i < ids.length; i++) rankOf.set(ids[i]!, i)

  const patches = rustMergeGuardRuns(
    walls.map((w) => ({
      partRank: rankOf.get(w.partId)!,
      origin: w.origin,
      axis: w.axis,
      hy: w.hy,
      hz: w.hz,
      spans: w.spans,
    })),
  )

  for (const p of patches) {
    const wall = walls[p.wallIndex]!
    let run = result.get(wall.partId)
    if (!run) {
      run = { walls: {} }
      result.set(wall.partId, run)
    }
    run.walls[wall.key] = p.spans
  }
  return result
}

/**
 * Change signature: the spans a part will emit for each side. Folded into simResolvedKey so that a member
 * joining/leaving a run, or any member moving, rebuilds the owner (which holds the merged body) as well as
 * the member itself.
 */
export function guardRunsKey(run: GuardRun | undefined): string {
  if (!run) return ''
  return Object.keys(run.walls)
    .sort()
    .map((k) => `${k}=${run.walls[k]!.map(([a, b]) => `${a.toFixed(4)}:${b.toFixed(4)}`).join(',')}`)
    .join('|')
}
