import { rustBuildingHalf } from '../core/geometry/partGeometryKernel'
import type { BuildingPart } from '../core/types'

export { rustBuildingBoxes as buildingBoxes, type YawBox } from '../core/geometry/partGeometryKernel'

/** A building may extend past the default slab. Its walls and corner clearance
 * use the same Rust geometry in contact physics, guided runs and JS projects. */
export function groundHalfExtent(parts: readonly { type: string; position: readonly number[]; rotationY: number; params?: unknown }[], base: number): number {
  let half = base
  for (const p of parts) {
    if (p.type === 'building') half = rustBuildingHalf(p as BuildingPart, half)
  }
  return half
}
