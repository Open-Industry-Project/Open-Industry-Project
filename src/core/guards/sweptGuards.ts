import type { PartInstance } from '../types'
import { FRAME_WALL_THICKNESS, GUARD_COLLISION_THICKNESS, GUARD_THICKNESS, MAX_SEGMENT_DEG } from '../types'
import type { SweepRowFrame } from '../conveyor/sweepPath'
import { sweepPoseAt, sweepStations } from '../conveyor/sweepPath'
import { bedView } from '../parts/partGeometry'
import { rotateXZ } from '../transforms'
import type { GuardWall } from './beltGuards'
import { yawTiltQuat } from './beltGuards'
import { guardHeightOf } from './guardHeight'

/**
 * The single enumeration of a swept deck's side-guard collision boxes: one wall per deck wedge, following the
 * same centreline stations the facets do (geometry/sweepColliders.ts). Shared by the sim's builder (world.ts
 * addCustomSweptGuards) and the cross-part merge resolver (guardRuns.ts), exactly like beltGuardWalls and
 * curvedGuardWalls: the merge is keyed by wall, so both sides must walk the same list in the same order.
 *
 * Why the swept bed needs its own, rather than the generic authored-box channel every other drawn bed without
 * host-built guards uses: that channel is one axis-aligned box per submesh (guards/functionGuards.ts), so a rail
 * drawn along a spiral would become a solid block around the whole helix. A rail that turns and climbs has to be
 * cut into pieces along the centreline, which is what the deck already does.
 *
 * Only a straight row's walls can ever be collinear with a butted neighbour. A curved row's turn, and the
 * sameWall parallel test rejects them without needing a special case, as it does for a curve's chords.
 *
 * Each wall is its own static body, so a box riding hard along a curved rail crosses a seam every segment, where
 * Jolt's enhanced internal edge removal does not reach (the GHOST_* notes in sim/conveyorContacts.ts; a curve's
 * chords have the same seams). It costs the box speed rather than sending it anywhere: a box pressed against the
 * rail of a three-turn gravity chute covered about a third of it in six seconds and was still moving
 * (verify-swept-guard-holds.mjs); what the same slide costs without a rail beside it is not measured. A straight
 * row is one station step, so it is already one wall a side with no seam to merge away: the seams are all inside
 * the turns, and only a coarser segment ceiling or one swept body would take them out.
 */

const DEG = Math.PI / 180

/** A point on a rail: the centreline at `s` pushed `lateral` toward the inside of the turn, which is the
 *  `(-sin h, -cos h)` normal every swept reader uses (conveyor/sweepPath.ts sweepCandidatesAt). */
function railPoint(frames: readonly SweepRowFrame[], s: number, lateral: number): { x: number; y: number; z: number } {
  const p = sweepPoseAt(frames, s)!
  return { x: p.x - lateral * Math.sin(p.heading), y: p.y, z: p.z - lateral * Math.cos(p.heading) }
}

/**
 * Where to place a rail segment across the deck, so an inscribed chord's deck-facing face stays off the deck.
 *
 * A chord between two stations is tightest at its midpoint. The rail on the OUTSIDE of a turn faces inward
 * there, so its placement radius divides out the inscription, as a curve's outer rail does (curvedGuards.ts).
 * The rail on the inside faces outward, and its chord leaves a hair of gap rather than intruding, so it is
 * placed as declared.
 */
function placeLateral(f: SweepRowFrame, lateral: number, segLen: number): number {
  if (f.turn === 0) return lateral
  const r = f.row.radius
  const ar = Math.abs(r)
  const sgn = Math.sign(r)
  const d = ar - sgn * lateral // the rail's own radius from the turn centre
  if (d <= ar) return lateral
  return sgn * (ar - d / Math.cos(Math.abs(segLen / r) / 2))
}

export function sweptGuardWalls(part: PartInstance): GuardWall[] {
  const view = bedView(part, 'sweep')
  if (!view) return []
  if (!view.leftGuard && !view.rightGuard) return []
  const py = part.position[1]
  const gh = guardHeightOf(part)
  // the sheet-metal profile every guard family shares (see beltGuards.ts) - named constants, not literals, so a
  // swept rail butted to a straight one keeps the cross-section a heterogeneous merge needs
  const hy = (gh + GUARD_THICKNESS) / 2
  const hz = GUARD_COLLISION_THICKNESS / 2
  const guardN = (gh - GUARD_THICKNESS) / 2
  // the rail's deck-facing face belongs just outside the deck edge, where the part draws its own rail; the
  // collider centre sits one half-sheet further out again
  const off = view.width / 2 + FRAME_WALL_THICKNESS + hz
  const stations = sweepStations(view.frames, MAX_SEGMENT_DEG * DEG)
  const out: GuardWall[] = []
  // lateral is positive toward a turn's inside, which at heading 0 is local -Z: the left side, looking along
  // travel. Left is therefore the inside of a positive-radius turn.
  for (const [on, sign, side] of [
    [view.leftGuard, 1, -1],
    [view.rightGuard, -1, 1],
  ] as const) {
    if (!on) continue
    let i = 0
    for (let k = 1; k < stations.length; k++) {
      const sa = stations[k - 1]!.s
      const sb = stations[k]!.s
      if (sb - sa <= 1e-6) continue
      // the step between stations k-1 and k belongs to station k's row (sweepStations)
      const lateral = placeLateral(view.frames[stations[k]!.row]!, sign * off, sb - sa)
      const a = railPoint(view.frames, sa, lateral)
      const b = railPoint(view.frames, sb, lateral)
      const dx = b.x - a.x
      const dz = b.z - a.z
      const dy = b.y - a.y
      const planLen = Math.hypot(dx, dz)
      if (planLen <= 1e-6) continue
      // travel is (cos h, -sin h), so a plan direction reads back as a heading, and a yaw of h turns the box's
      // own local +X onto it (transforms.ts rotateXZ)
      const yaw = Math.atan2(-dz, dx)
      const tilt = Math.atan2(dy, planLen)
      // the rail stands perpendicular to its own chord, not straight up, exactly as a belt's inclined guard does
      const n = -guardN * Math.sin(tilt)
      const r = rotateXZ((a.x + b.x) / 2 + n * Math.cos(yaw), (a.z + b.z) / 2 - n * Math.sin(yaw), part.rotationY)
      out.push({
        key: `sweep:${side}:${i++}`,
        side,
        pos: [part.position[0] + r.x, py + (a.y + b.y) / 2 + guardN * Math.cos(tilt), part.position[2] + r.z],
        quat: yawTiltQuat(part.rotationY + yaw, tilt),
        halfLen: Math.hypot(planLen, dy) / 2,
        hy,
        hz,
      })
    }
  }
  return out
}
