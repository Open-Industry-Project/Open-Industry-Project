import type { PartInstance } from '../types'
import { bedView } from '../parts/partGeometry'
import { rustSweptGuardWalls } from '../geometry/partGeometryKernel'
import type { GuardWall } from './beltGuards'
import { guardHeightOf } from './guardHeight'

/**
 * Swept deck side-guard collision boxes (one wall per deck wedge along the centreline stations),
 * backed by `engine/part-geometry`.
 */
export function sweptGuardWalls(part: PartInstance): GuardWall[] {
  const view = bedView(part, 'sweep')
  if (!view || (!view.leftGuard && !view.rightGuard)) return []
  return rustSweptGuardWalls(
    view.frames,
    view.width,
    guardHeightOf(part),
    view.leftGuard,
    view.rightGuard,
    part.position,
    part.rotationY,
  ).map((w) => ({
    key: `sweep:${w.side}:${w.index}`,
    side: w.side,
    pos: w.pos,
    quat: w.quat,
    halfLen: w.halfLen,
    hy: w.hy,
    hz: w.hz,
  }))
}
