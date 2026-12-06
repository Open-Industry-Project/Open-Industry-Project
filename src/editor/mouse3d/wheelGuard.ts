// While the 3D mouse moves the view, the mouse wheel is ignored app-wide: the view takes one zoom input at a time,
// and a wheel during a gesture would zoom on top of the 3D mouse's own push and pull. Only motion past the deadzone
// counts (the motion the view is given), so a hand resting on the cap leaves the wheel working. Installed by the device
// code (device.ts), so a page with no 3D mouse never has the listener.

import type { Mouse3dMotion } from '../../core/mouse3d'

/** a wheel this long after the 3D mouse last moved the view still counts as during the gesture */
export const WHEEL_GUARD_MS = 150

/** Pure: whether a wheel event at `now` falls in the window after the 3D mouse last moved the view. */
export function wheelSwallowed(lastMotionAt: number | null, now: number): boolean {
  return lastMotionAt !== null && now - lastMotionAt <= WHEEL_GUARD_MS
}

/** When the 3D mouse last gave the view a non-zero motion. */
export class WheelMotion {
  private lastMotionAt: number | null = null

  /** one motion as the view is given it (deadzone, locks and dominant axis already applied); null is none */
  motion(m: Mouse3dMotion | null, now: number): void {
    if (m && (m.tx !== 0 || m.ty !== 0 || m.tz !== 0 || m.rx !== 0 || m.ry !== 0 || m.rz !== 0)) this.lastMotionAt = now
  }

  swallows(now: number): boolean {
    return wheelSwallowed(this.lastMotionAt, now)
  }
}

/**
 * One capture-phase listener on the window, ahead of every other wheel listener: inside the window it cancels the
 * event (no scroll) and stops it (no zoom). The return removes it.
 */
export function installWheelGuard(motion: WheelMotion): () => void {
  const onWheel = (e: WheelEvent): void => {
    if (!motion.swallows(performance.now())) return
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  window.addEventListener('wheel', onWheel, { capture: true, passive: false })
  return () => window.removeEventListener('wheel', onWheel, { capture: true })
}
