import { corners, dot, ident, minus, plus, times, unit } from '../../core/geometry/affine'
import type { Vec3 } from '../../core/rig/rigPose'
import type { PartInstance } from '../../core/types'
import type { FocusOptions, FocusSight, ViewDirection } from '../api'
import { distanceUnderRoof, roofedShells } from '../viewport/shellFraming'
import { poseOf, type Pose, type Projection } from './projection'
import { centre, radius, type Queries } from './queries'
import { rustEasePose } from './sceneMeshKernel'
import { clearest, SIGHT_CONTACT, SIGHT_MAX_PARTS, SIGHT_SPREAD } from './sight'

export const maxDistance = 500
/** Closest an orbit comes to straight down. Rust `look` uses a fixed right vector once sin² of this angle is under
 *  1e-12. A limit on that threshold makes rounding switch between the two and the view flickers. */
export const minPolar = 1e-4
export const maxPolar = Math.PI / 2 - 0.05
const xyz = ([x, y, z]: Vec3) => ({ x, y, z })
const mix = (a: Vec3, b: Vec3, t: number) => plus(times(a, 1 - t), times(b, t))

export function frame(
  q: Queries, parts: Iterable<PartInstance>, camera: Projection, ids: readonly string[], opts: FocusOptions = {},
): { pose: Pose; sight: FocusSight | null } {
  const box = q.bounds(ids)
  const center: Vec3 = box ? centre(box) : [0, 0.5, 0]
  const fit = Math.min(maxDistance, Math.max(1.5, (box ? radius(box) : 6) * 2.2))
  const shells = roofedShells(parts)
  const directions: readonly ViewDirection[] = opts.from?.length
    ? typeof opts.from[0] === 'number' ? [opts.from as ViewDirection] : opts.from as readonly ViewDirection[]
    : [times(camera.forward, -1)]
  const inset = Math.min(Math.max(opts.insetBottom ?? 0, 0), 0.8)
  const poses = directions.map(v => {
    const d = unit(Math.hypot(...v) > 0.001 ? [...v] : [1, 1, 1])
    const dist = distanceUnderRoof(xyz(center), xyz(d), fit, shells, 1.5)
    const up = minus([0, 1, 0], times(d, d[1]))
    const target = inset && dot(up, up) > 1e-6 ? minus(center, times(unit(up), dist * inset * camera.tan)) : center
    return { eye: plus(target, times(d, dist)), target }
  })
  const see = typeof opts.see === 'string' ? [opts.see] : opts.see
  let index = 0
  let sight: FocusSight | null = null
  if (see?.length) {
    const targets = see.map((id, i) => {
      const b = i < SIGHT_MAX_PARTS ? q.bounds([id]) : null
      const points: Vec3[] = []
      if (b) {
        const c = centre(b)
        points.push(c, ...corners(ident(), b.min, b.max).map(p => mix(c, p, SIGHT_SPREAD)))
      }
      return { id, points }
    })
    const result = clearest(poses.map(p => p.eye), targets, (origin, at, id) => {
      const v = minus(at, origin)
      const hit = q.cast({ origin, direction: unit(v) }, Math.hypot(...v) - SIGHT_CONTACT).find(h => h.partId)
      return !hit || hit.partId === id
    })
    index = result.index
    sight = result.sight
  }
  const { eye, target } = poses[index]!
  return { pose: poseOf(eye, target), sight }
}

export function spherical(theta: number, phi: number): Vec3 {
  const s = Math.sin(phi)
  return [Math.sin(theta) * s, Math.cos(phi), Math.cos(theta) * s]
}

export function angles(v: Vec3) {
  return { theta: Math.atan2(v[0], v[2]), phi: Math.acos(Math.max(-1, Math.min(1, v[1]))) }
}

/** The orbit angles a camera is at. The azimuth comes from camera right, since straight down the forward vector has
 *  none: atan2(-0, -0) is -pi, which would spin the screen half a turn. */
export function orbitAngles({ forward, right }: Pick<Projection, 'forward' | 'right'>) {
  return { theta: Math.atan2(-right[2] || 0, right[0]), phi: angles(times(forward, -1)).phi }
}

/** Interpolate around the target. A straight path through it would cross the near plane on opposite views. */
export function axisViewDir(dir: ViewDirection): Vec3 | null {
  const { theta, phi } = angles(unit([...dir]))
  return phi > maxPolar + 0.1 ? null : spherical(theta, Math.min(maxPolar, phi))
}

export function clickedAxis(camera: Projection, dir: Vec3, moving: boolean): Vec3 {
  // Flip a repeated click only after the side view has settled at its polar limit.
  const side = !moving && dir[1] === 0 && axisViewDir(dir)
  return side && dot(side, camera.forward) < -Math.cos(0.01) ? times(dir, -1) : dir
}

export function ease(from: Projection, to: Projection, t: number): Pose {
  if (t >= 1) return to.pose
  const { eye, target } = rustEasePose(from.forward, from.target, from.distance, to.forward, to.target, to.distance, t)
  return poseOf(eye, target)
}
