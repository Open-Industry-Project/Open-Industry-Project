import type { Vec3 } from '../../core/rig/rigPose'
import { rustZoomAt } from './sceneMeshKernel'

/**
 * Wheel zoom toward the cursor. The view picks a pivot (the surface under the cursor, else a
 * point on the cursor ray) and every wheel step scales the camera and the orbit target about it
 * (a homothety). That keeps the pivot under the cursor, never rotates the view, and makes each
 * step proportional to how far away the thing you point at is: fast across the hall, fine at a
 * sensor.
 */
export const WHEEL_ZOOM = {
  perNotch: 0.88,
  notchDelta: 100,
  maxNotchesPerEvent: 3,
  smoothTau: 0.07,
  minPivotDistance: 0.3,
  minTargetDistance: 0.2,
} as const

export function wheelZoomLog(e: { deltaY: number; deltaMode: number; ctrlKey: boolean }): number {
  let delta = e.deltaY
  if (e.deltaMode === 1) delta *= 16
  else if (e.deltaMode === 2) delta *= 100
  if (e.ctrlKey) delta *= 10
  const notches = Math.max(-WHEEL_ZOOM.maxNotchesPerEvent, Math.min(WHEEL_ZOOM.maxNotchesPerEvent, delta / WHEEL_ZOOM.notchDelta))
  return -notches * Math.log(WHEEL_ZOOM.perNotch)
}

export function zoomAt(
  eye: Vec3, target: Vec3, pivot: Vec3, logScale: number,
  opts: { orthographic: boolean; maxDistance: number; floorY?: number },
): { eye: Vec3; target: Vec3; applied: number } {
  return rustZoomAt(eye, target, pivot, logScale, opts.orthographic, opts.maxDistance, opts.floorY)
}
