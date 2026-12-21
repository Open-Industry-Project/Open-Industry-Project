// 3D mouse (6-DoF) navigation for the wgpu camera: integrates the latest motion vector each
// frame into orbit, pan and dolly around a gesture pivot, or into flight while freelook is active.

import { dot, minus, plus, times } from '../../core/geometry/affine'
import type { Mouse3dMotion } from '../../core/mouse3d'
import type { Vec3 } from '../../core/rig/rigPose'
import { angles, maxDistance, maxPolar, spherical } from '../scene/framing'
import { poseOf, Projection, type Pose } from '../scene/projection'
import { centre, type Queries } from '../scene/queries'
import { WHEEL_ZOOM } from '../scene/wheel'

/** Reports older than this read as zero so an unplugged or silent device stops the camera. */
export const MOUSE3D_STALE_MS = 250
/** Full-deflection turn rate in rad/s. */
const ROTATE_RATE = 1.5
/** Full-deflection pan in orbit distances per second. */
const PAN_RATE = 1
/** Full-deflection dolly rate: distance scales by exp(-DOLLY_RATE * tz * dt). */
const DOLLY_RATE = 1.5
/** Magnitudes below this read as at rest. */
const DEAD = 1e-4
/** Polar clamp away from straight up, safely outside camera.rs's 1e-12 pole fallback. */
const POLE_EPS = 1e-4

/** Per-view 3D mouse state held by Navigation. */
export class Mouse3dNavState {
  motion: Mouse3dMotion | null = null
  lastInputTime = 0
  active = false
  pointer: { x: number; y: number } | null = null
  pivot: Vec3 | null = null
}

/** Narrow interface applyMouse3d drives on Navigation. */
export interface Mouse3dNavHost {
  camera(): Projection
  readonly blocked: boolean
  readonly flying: boolean
  readonly flySpeed: number
  readonly minDistance?: number
  readonly maxDistance?: number
  onStart(): void
  pickPivot(pointer: { x: number; y: number } | null): Vec3 | null
  applyPose(pose: Pose): void
  turn(dYaw: number, dPitch: number): void
  translate(by: Vec3): void
}

/** Store the latest device motion; null clears it. */
export function setMouse3dMotion(state: Mouse3dNavState, m: Mouse3dMotion | null, now = performance.now()): void {
  state.motion = m ? { tx: m.tx, ty: m.ty, tz: m.tz, rx: m.rx, ry: m.ry, rz: m.rz } : null
  state.lastInputTime = now
}

/**
 * Pick the point a 3D mouse gesture orbits about: surface under pointer, else visible selection
 * centre, else visible scene centre, else null (orbit target).
 */
export function pickMouse3dPivot(
  camera: Projection,
  queries: Pick<Queries, 'cast' | 'bounds'>,
  selection: readonly string[],
  pointer: { x: number; y: number } | null,
): Vec3 | null {
  if (pointer) {
    const hit = queries.cast(camera.ray(pointer.x, pointer.y), camera.far)[0]
    if (hit) return [...hit.point]
  }
  if (selection.length > 0) {
    const box = queries.bounds(selection)
    if (box) {
      const c = centre(box)
      if (camera.project(c).visible) return c
    }
  }
  const all = queries.bounds([])
  if (all) {
    const c = centre(all)
    if (camera.project(c).visible) return c
  }
  return null
}

function clampAxis(v: number): number {
  if (!Number.isFinite(v) || Math.abs(v) < DEAD) return 0
  return Math.max(-1, Math.min(1, v))
}

function endGesture(state: Mouse3dNavState): void {
  state.active = false
  state.pivot = null
}

/** Integrate the latest 3D mouse motion over dt seconds. Returns true when the camera moved. */
export function applyMouse3d(
  state: Mouse3dNavState,
  host: Mouse3dNavHost,
  dt: number,
  now = performance.now(),
): boolean {
  const m = state.motion
  const fresh = m !== null && now - state.lastInputTime <= MOUSE3D_STALE_MS
  const tx = fresh ? clampAxis(m.tx) : 0
  const ty = fresh ? clampAxis(m.ty) : 0
  const tz = fresh ? clampAxis(m.tz) : 0
  const rx = fresh ? clampAxis(m.rx) : 0
  const ry = fresh ? clampAxis(m.ry) : 0
  // Roll is ignored so the camera stays aligned with the world-up navigation rig.
  const idle = tx === 0 && ty === 0 && tz === 0 && rx === 0 && ry === 0
  if (idle || host.blocked || dt <= 0) {
    if (state.active) endGesture(state)
    return false
  }
  if (!state.active) {
    state.active = true
    host.onStart()
    state.pivot = host.flying ? null : host.pickPivot(state.pointer)
  }
  if (host.flying) {
    if (rx !== 0 || ry !== 0) host.turn(ry * ROTATE_RATE * dt, rx * ROTATE_RATE * dt)
    if (tx !== 0 || ty !== 0 || tz !== 0) {
      const p = host.camera()
      const move = plus(plus(times(p.right, tx), times(p.up, ty)), times(p.forward, tz))
      host.translate(times(move, host.flySpeed * dt))
    }
    return true
  }
  let p = host.camera()
  const mode = p.ortho ? 'orthographic' : 'perspective'
  if (rx !== 0 || ry !== 0) {
    const start = p
    const a = angles(times(start.forward, -1))
    // Derive azimuth from camera right so an exact top view (phi = 0, forward = [0, -1, 0])
    // keeps its screen orientation instead of jumping by pi from atan2(-0, -0).
    const baseTheta = Math.atan2(-start.right[2] || 0, start.right[0])
    const theta = baseTheta + ry * ROTATE_RATE * dt
    const phi = Math.max(POLE_EPS, Math.min(maxPolar, a.phi + rx * ROTATE_RATE * dt))
    const axis = spherical(theta, phi)
    const turned = new Projection(poseOf(plus(start.target, times(axis, start.distance)), start.target), mode, start.rect)
    if (state.pivot) {
      const offset = minus(state.pivot, start.target)
      const shift = plus(
        plus(times(turned.right, dot(offset, start.right)), times(turned.up, dot(offset, start.up))),
        times(turned.forward, dot(offset, start.forward)),
      )
      const delta = minus(offset, shift)
      p = new Projection(poseOf(plus(turned.eye, delta), plus(turned.target, delta)), mode, start.rect)
    } else {
      p = turned
    }
  }
  if (tx !== 0 || ty !== 0) {
    const move = plus(times(p.right, tx * p.distance * PAN_RATE * dt), times(p.up, ty * p.distance * PAN_RATE * dt))
    p = new Projection(poseOf(plus(p.eye, move), plus(p.target, move)), mode, p.rect)
  }
  if (tz !== 0) {
    const minDist = host.minDistance ?? WHEEL_ZOOM.minTargetDistance
    const maxDist = host.maxDistance ?? maxDistance
    const dist = Math.max(minDist, Math.min(maxDist, p.distance * Math.exp(-DOLLY_RATE * tz * dt)))
    p = new Projection(poseOf(plus(p.target, times(p.forward, -dist)), p.target), mode, p.rect)
  }
  host.applyPose(p.pose)
  return true
}
