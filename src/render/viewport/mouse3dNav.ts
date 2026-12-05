// 3D mouse (6-DoF) camera navigation: the editor hands the view the device's latest
// motion, and each frame turns it into an orbit, pan and dolly about the orbit target, or into
// a flight while freelook is active.

import { Spherical, Vector3 } from 'three'
import type { PerspectiveCamera } from 'three'
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Freelook } from './freelook'
import { notePivotStart, shiftToPivot } from './viewCamera'
import type { CameraNavState } from './viewCamera'

/**
 * One device report as a camera motion, each axis a rate in [-1, 1] (1 = full deflection):
 * +tx right, +ty up, +tz forward (dolly in), +rx pitch up, +ry yaw left, +rz roll.
 */
export interface Mouse3dMotion {
  tx: number
  ty: number
  tz: number
  rx: number
  ry: number
  rz: number
}

/** a report older than this reads as zero: a device unplugged mid-push must not keep the camera moving */
export const MOUSE3D_STALE_MS = 250
/** full-deflection turn rate, rad/s */
const ROTATE_RATE = 1.5
/** full-deflection pan, in orbit distances per second */
const PAN_RATE = 1
/** full-deflection dolly: the distance shrinks by exp(-DOLLY_RATE) per second */
const DOLLY_RATE = 1.5
/** axis values below this are the device at rest */
const DEAD = 1e-4
/** keeps the orbit off the poles, as OrbitControls' makeSafe does */
const POLE_EPS = 1e-6

/** the view's 3D mouse state (`view.mouse3d`) */
export class Mouse3dNavState {
  /** the latest report, or null when the device is gone */
  motion: Mouse3dMotion | null = null
  /** performance.now() of the latest report */
  lastInputTime = 0
  /** a puck gesture is moving the camera: it has not settled (trackCameraSettle) */
  active = false
  /** scales every rate */
  speed = 1
  /** the pointer's last client position over the viewport, or null when it is outside */
  pointer: { x: number; y: number } | null = null
  /** the point the running gesture turns about, or null for the orbit target */
  pivot: Vector3 | null = null
  readonly offset = new Vector3()
  readonly axis = new Vector3()
  readonly move = new Vector3()
  readonly sph = new Spherical()
}

/** what the 3D mouse reaches on the view beyond its own state */
export interface Mouse3dHost {
  readonly camera: PerspectiveCamera & { readonly orthographic: boolean }
  readonly controls: Pick<OrbitControls, 'target' | 'enabled' | 'minDistance' | 'maxDistance' | 'minPolarAngle' | 'maxPolarAngle'>
  readonly nav: Pick<CameraNavState, 'focusAnim' | 'zoomPending' | 'orbitPivot' | 'pivotM' | 'pivotQ0' | 'pivotQ1' | 'pivotT0' | 'pivotD' | 'pivotRD'>
  readonly freelook: Pick<Freelook, 'active' | 'isPanning' | 'flySpeed' | 'turn'>
  readonly pilot: { readonly active: boolean }
  readonly xr: { readonly presenting: boolean } | null
  stopFollow(): void
  /** the point a gesture starting now turns about (viewCamera.pickMouse3dPivot), or null for the orbit target */
  pickPivot(pointer: { x: number; y: number } | null): Vector3 | null
}

/** store a device report; null = the device went away */
export function setMouse3dMotion(state: Mouse3dNavState, m: Mouse3dMotion | null, now = performance.now()): void {
  state.motion = m ? { tx: m.tx, ty: m.ty, tz: m.tz, rx: m.rx, ry: m.ry, rz: m.rz } : null
  state.lastInputTime = now
}

function clampAxis(v: number): number {
  if (!Number.isFinite(v) || Math.abs(v) < DEAD) return 0
  return Math.max(-1, Math.min(1, v))
}

function endGesture(state: Mouse3dNavState, view: Mouse3dHost): void {
  state.active = false
  state.pivot = null
  view.nav.orbitPivot = null
}

/**
 * Per frame, after the focus ease and before OrbitControls' update: move the camera by the latest
 * motion over `dt` seconds. Returns whether it moved anything.
 */
export function applyMouse3d(state: Mouse3dNavState, view: Mouse3dHost, dt: number, now = performance.now()): boolean {
  const m = state.motion
  const fresh = m !== null && now - state.lastInputTime <= MOUSE3D_STALE_MS
  const blocked = view.xr?.presenting === true || view.pilot.active || view.freelook.isPanning
  const flying = view.freelook.active
  const tx = fresh ? clampAxis(m.tx) : 0
  const ty = fresh ? clampAxis(m.ty) : 0
  const tz = fresh ? clampAxis(m.tz) : 0
  const rx = fresh ? clampAxis(m.rx) : 0
  const ry = fresh ? clampAxis(m.ry) : 0
  // roll is unused in both modes: a tilted horizon fights OrbitControls' world-up rig and freelook's yaw/pitch
  const idle = tx === 0 && ty === 0 && tz === 0 && rx === 0 && ry === 0
  // a cancelled pointer drag disables the controls until release; the orbit waits for it too
  if (idle || blocked || dt <= 0 || (!flying && !view.controls.enabled)) {
    if (state.active) endGesture(state, view)
    return false
  }
  if (!state.active) {
    // a new gesture: drop what would fight it, as a freelook start does
    state.active = true
    view.nav.focusAnim = null
    view.nav.zoomPending = 0
    view.stopFollow()
    // a flight turns about the camera itself
    state.pivot = flying ? null : view.pickPivot(state.pointer)
  }
  // OrbitControls' update clears the pivot on a frame that turns nothing, so it is set again each frame
  view.nav.orbitPivot = state.pivot
  const k = state.speed * dt
  const cam = view.camera
  if (flying) {
    view.freelook.turn(ry * ROTATE_RATE * k, rx * ROTATE_RATE * k)
    const v = state.move.set(tx, ty, -tz).applyQuaternion(cam.quaternion)
    cam.position.addScaledVector(v, view.freelook.flySpeed * k)
    return true
  }
  const c = view.controls
  const target = c.target
  const off = state.offset.subVectors(cam.position, target)
  if (rx !== 0 || ry !== 0) {
    if (state.pivot) notePivotStart(view)
    // turning the camera with its target fixed: yaw left spins the offset about world Y the same way,
    // pitch up swings the camera down under the target (phi grows)
    const sph = state.sph.setFromVector3(off)
    sph.theta += ry * ROTATE_RATE * k
    sph.phi = Math.min(Math.max(sph.phi + rx * ROTATE_RATE * k, c.minPolarAngle, POLE_EPS), c.maxPolarAngle, Math.PI - POLE_EPS)
    off.setFromSpherical(sph)
    cam.position.copy(target).add(off)
    cam.lookAt(target)
    // the same translation an orbit drag adds, so the pivot stays put on screen
    if (state.pivot) shiftToPivot(view, state.pivot)
  }
  if (tx !== 0 || ty !== 0) {
    const dist = off.length()
    const v = state.move.set(tx, ty, 0).applyQuaternion(cam.quaternion).multiplyScalar(dist * PAN_RATE * k)
    cam.position.add(v)
    target.add(v)
  }
  if (tz !== 0) {
    const f = Math.exp(-DOLLY_RATE * tz * k)
    if (cam.orthographic) {
      // syncProjection folds the zoom back into the orbit distance (and clamps it) the same frame
      cam.zoom /= f
      cam.updateProjectionMatrix()
    } else {
      const dist = Math.min(Math.max(off.length() * f, c.minDistance), c.maxDistance)
      off.setLength(dist)
      cam.position.copy(target).add(off)
    }
  }
  return true
}
