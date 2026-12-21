import type { PartInstance } from '../types'
import { ARC_END_EXT } from '../types'
import { guardHeightOf } from './guardHeight'
import { bedView, curvedGizmoOf } from '../parts/partGeometry'
import { rustCurvedGuardWalls } from '../geometry/partGeometryKernel'
import type { GuardWall } from './beltGuards'

/**
 * Curved conveyor side-guard collision boxes (arc chord walls + straight tangent lead-in/out stubs),
 * backed by `engine/part-geometry`.
 */
export function curvedGuardWalls(part: PartInstance): GuardWall[] {
  const view = bedView(part, 'arc')
  if (!view) return []
  const stub = curvedGizmoOf(part)?.endExt ?? ARC_END_EXT
  return rustCurvedGuardWalls(
    view.innerRadius,
    view.width,
    view.sweepDeg,
    guardHeightOf(part),
    view.innerGuard,
    view.outerGuard,
    stub,
    part.position,
    part.rotationY,
  ).map((w) => ({
    key: `curve:${w.side}:${w.index}`,
    side: w.side,
    pos: w.pos,
    quat: w.quat,
    halfLen: w.halfLen,
    hy: w.hy,
    hz: w.hz,
  }))
}
