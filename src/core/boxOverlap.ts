// Whether two boxes share any space: the separating-axis test over the 15 axes of two oriented boxes. A zone that
// counts by overlap (RigLink.zone.counts) uses it, so a detector head answers while any of a body is inside.

import type { Quat, Vec3 } from './rig/rigPose'

// Keeps an edge pair that is nearly parallel from producing a false separating axis out of rounding.
const EPS = 1e-9

/**
 * Does box B overlap box A? A is axis-aligned at the origin with half extents `a`. B has half extents `b`, its
 * centre at `c` and its orientation `q`, both in A's frame. Touching counts as overlapping.
 */
export function boxesOverlap(a: Vec3, c: Vec3, q: Quat, b: Vec3): boolean {
  const x = q[0], y = q[1], z = q[2], w = q[3]
  // r[i][j]: B's axis j along A's axis i
  const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - z * w), r02 = 2 * (x * z + y * w)
  const r10 = 2 * (x * y + z * w), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - x * w)
  const r20 = 2 * (x * z - y * w), r21 = 2 * (y * z + x * w), r22 = 1 - 2 * (x * x + y * y)
  const a00 = Math.abs(r00) + EPS, a01 = Math.abs(r01) + EPS, a02 = Math.abs(r02) + EPS
  const a10 = Math.abs(r10) + EPS, a11 = Math.abs(r11) + EPS, a12 = Math.abs(r12) + EPS
  const a20 = Math.abs(r20) + EPS, a21 = Math.abs(r21) + EPS, a22 = Math.abs(r22) + EPS
  const t0 = c[0], t1 = c[1], t2 = c[2]
  const ax = a[0], ay = a[1], az = a[2]
  const bx = b[0], by = b[1], bz = b[2]
  // A's three axes
  if (Math.abs(t0) > ax + bx * a00 + by * a01 + bz * a02) return false
  if (Math.abs(t1) > ay + bx * a10 + by * a11 + bz * a12) return false
  if (Math.abs(t2) > az + bx * a20 + by * a21 + bz * a22) return false
  // B's three axes
  if (Math.abs(t0 * r00 + t1 * r10 + t2 * r20) > ax * a00 + ay * a10 + az * a20 + bx) return false
  if (Math.abs(t0 * r01 + t1 * r11 + t2 * r21) > ax * a01 + ay * a11 + az * a21 + by) return false
  if (Math.abs(t0 * r02 + t1 * r12 + t2 * r22) > ax * a02 + ay * a12 + az * a22 + bz) return false
  // the nine cross products of one axis of each
  if (Math.abs(t2 * r10 - t1 * r20) > ay * a20 + az * a10 + by * a02 + bz * a01) return false
  if (Math.abs(t2 * r11 - t1 * r21) > ay * a21 + az * a11 + bx * a02 + bz * a00) return false
  if (Math.abs(t2 * r12 - t1 * r22) > ay * a22 + az * a12 + bx * a01 + by * a00) return false
  if (Math.abs(t0 * r20 - t2 * r00) > ax * a20 + az * a00 + by * a12 + bz * a11) return false
  if (Math.abs(t0 * r21 - t2 * r01) > ax * a21 + az * a01 + bx * a12 + bz * a10) return false
  if (Math.abs(t0 * r22 - t2 * r02) > ax * a22 + az * a02 + bx * a11 + by * a10) return false
  if (Math.abs(t1 * r00 - t0 * r10) > ax * a10 + ay * a00 + by * a22 + bz * a21) return false
  if (Math.abs(t1 * r01 - t0 * r11) > ax * a11 + ay * a01 + bx * a22 + bz * a20) return false
  if (Math.abs(t1 * r02 - t0 * r12) > ax * a12 + ay * a02 + bx * a21 + by * a20) return false
  return true
}
