// Column-major transforms shared by model import, authoring and the viewport.
import { apply, fromTRS } from '../glbBox'
import type { Quat, Vec3 } from '../rig/rigPose'
import { clamp } from '../math'

export { apply, fromTRS, mul, ident } from '../glbBox'

export function direction(m: readonly number[], v: readonly number[]): Vec3 {
  return [
    m[0]! * v[0]! + m[4]! * v[1]! + m[8]! * v[2]!,
    m[1]! * v[0]! + m[5]! * v[1]! + m[9]! * v[2]!,
    m[2]! * v[0]! + m[6]! * v[1]! + m[10]! * v[2]!,
  ]
}

export const plus = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const times = (v: Vec3, factor: number): Vec3 => [v[0] * factor, v[1] * factor, v[2] * factor]
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const cross = (a: Vec3, b: Vec3): Vec3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const unit = (v: Vec3): Vec3 => times(v, 1 / (Math.hypot(...v) || 1))
export const column = (m: readonly number[], i: number): Vec3 => [m[i * 4]!, m[i * 4 + 1]!, m[i * 4 + 2]!]

/** Invert the basis and translation. Hidden, zero-scale instances have no inverse. */
export function inverse(m: readonly number[]): number[] | null {
  const x = column(m, 0), y = column(m, 1), z = column(m, 2), p = column(m, 3)
  const yz = cross(y, z)
  const det = dot(x, yz)
  if (det === 0 || !Number.isFinite(det)) return null
  const u = times(yz, 1 / det), v = times(cross(z, x), 1 / det), w = times(cross(x, y), 1 / det)
  return [u[0], v[0], w[0], 0, u[1], v[1], w[1], 0, u[2], v[2], w[2], 0, -dot(p, u), -dot(p, v), -dot(p, w), 1]
}

/** Rigid orientation in a scaled basis. Put a reflection on the first scale axis. */
export function orientation(m: readonly number[]): Quat {
  let x = unit(column(m, 0))
  const y = unit(column(m, 1)), z = unit(column(m, 2))
  if (dot(cross(x, y), z) < 0) x = times(x, -1)
  // The largest diagonal term avoids dividing by a small component near a half turn.
  const trace = x[0] + y[1] + z[2]
  let q: Quat
  if (trace > 0) q = [y[2] - z[1], z[0] - x[2], x[1] - y[0], 1 + trace]
  else if (x[0] > y[1] && x[0] > z[2]) q = [1 + 2 * x[0] - trace, y[0] + x[1], z[0] + x[2], y[2] - z[1]]
  else if (y[1] > z[2]) q = [y[0] + x[1], 1 + 2 * y[1] - trace, z[1] + y[2], z[0] - x[2]]
  else q = [z[0] + x[2], z[1] + y[2], 1 + 2 * z[2] - trace, x[1] - y[0]]
  const len = Math.hypot(...q)
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len]
}

export function eulerXYZ(q: Quat): Vec3 {
  const r = fromTRS(undefined, q)
  const y = Math.asin(clamp(r[8]!, -1, 1))
  if (Math.abs(r[8]!) >= 0.9999999) return [Math.atan2(r[6]!, r[5]!), y, 0]
  return [Math.atan2(-r[9]!, r[10]!), y, Math.atan2(-r[4]!, r[0]!)]
}

/** Transform a local bounding box by the eight corners, including reflections and non-uniform scale. */
export function corners(m: readonly number[], min: readonly number[], max: readonly number[]): Vec3[] {
  return Array.from({ length: 8 }, (_, i) => apply(m, [
    (i & 1 ? max : min)[0]!, (i & 2 ? max : min)[1]!, (i & 4 ? max : min)[2]!,
  ]))
}
