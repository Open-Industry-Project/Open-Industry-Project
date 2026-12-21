import type { BeltGuardOpeningSpec, PartInstance } from '../types'
import { guardHeightOf } from './guardHeight'
import type { PartPackage } from '../parts/partPackage'
import { bedView } from '../parts/partGeometry'
import { manualGuardOpenings } from '../conveyor/beltPath'
import { rustBeltGuardWalls } from '../geometry/partGeometryKernel'
import type { GuardExtents } from './guardExtents'
import type { GuardOpenings } from './guardOpenings'

/** Quaternion for a belt run/guard: yaw about world +Y, then tilt about the body's local +Z (cross-belt). */
export function yawTiltQuat(rotationY: number, angle: number): [number, number, number, number] {
  const sa = Math.sin(rotationY / 2)
  const ca = Math.cos(rotationY / 2)
  const sb = Math.sin(angle / 2)
  const cb = Math.cos(angle / 2)
  return [sa * sb, sa * cb, ca * sb, ca * cb]
}

/** A function-belt's `guardOpenings` numberList ([start m, end m, side ±1/0] rows) → guard-opening specs. */
export function parseGuardOpenings(v: unknown): BeltGuardOpeningSpec[] {
  if (!Array.isArray(v)) return []
  const out: BeltGuardOpeningSpec[] = []
  for (const row of v) {
    if (!Array.isArray(row) || row.length < 2) continue
    const a = Number(row[0]), b = Number(row[1]), sd = Number(row[2] ?? 0)
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue
    out.push({ arcStart: a, arcEnd: b, side: sd < 0 ? 'left' : sd > 0 ? 'right' : 'both' })
  }
  return out
}

export interface GuardWall {
  /** stable identity for the merge override - index is stable because both callers use this enumeration */
  key: string
  side: -1 | 1
  /** world centre of the wall box */
  pos: [number, number, number]
  /** world orientation (yaw composed with the chord's incline tilt) */
  quat: [number, number, number, number]
  /** half length along the wall's own local +X - the axis a merged span is measured in */
  halfLen: number
  hy: number
  hz: number
}

/**
 * Every side-guard collision box a belt-like part contributes, in world space, with neighbour openings and
 * snap extents already folded in. Backed by `engine/part-geometry`.
 */
export function beltGuardWalls(
  part: PartInstance,
  pkg: PartPackage,
  neighbor?: GuardOpenings,
  extents?: GuardExtents,
): GuardWall[] {
  const view = bedView(part, 'path')
  if (!view || (!view.leftGuard && !view.rightGuard)) return []
  const own = (part.params as Record<string, unknown>).guardOpenings
  const authored = own !== undefined ? own : pkg.params.guardOpenings?.default
  const BIG = 1e3
  const leftTrims: [number, number][] = [...(neighbor?.left ?? [])]
  const rightTrims: [number, number][] = [...(neighbor?.right ?? [])]
  if (extents?.leftBack !== undefined) leftTrims.push([-BIG, extents.leftBack])
  if (extents?.leftFront !== undefined) leftTrims.push([extents.leftFront, BIG])
  if (extents?.rightBack !== undefined) rightTrims.push([-BIG, extents.rightBack])
  if (extents?.rightFront !== undefined) rightTrims.push([extents.rightFront, BIG])

  const manual = manualGuardOpenings(parseGuardOpenings(authored))
  return rustBeltGuardWalls(
    view.segments,
    view.height,
    view.width,
    guardHeightOf(part),
    view.leftGuard,
    view.rightGuard,
    part.position,
    part.rotationY,
    leftTrims,
    rightTrims,
    manual.left,
    manual.right,
  ).map((w) => ({
    key: `belt:${w.side}:${w.index}`,
    side: w.side,
    pos: w.pos,
    quat: w.quat,
    halfLen: w.halfLen,
    hy: w.hy,
    hz: w.hz,
  }))
}
