// Whether two boxes share any space: the separating-axis test over the 15 axes of two oriented boxes. A zone that
// counts by overlap (RigLink.zone.counts) uses it, so a detector head answers while any of a body is inside.

import { geometry } from './cargoGeometry'
import type { Quat, Vec3 } from './rig/rigPose'

/**
 * Does box B overlap box A? A is axis-aligned at the origin with half extents `a`. B has half extents `b`, its
 * centre at `c` and its orientation `q`, both in A's frame. Touching counts as overlapping.
 */
export function boxesOverlap(a: Vec3, c: Vec3, q: Quat, b: Vec3): boolean {
  const d = geometry.data(13)
  d.set(a)
  d.set(c, 3)
  d.set(q, 6)
  d.set(b, 10)
  return !!geometry.wasm.boxes_overlap()
}
