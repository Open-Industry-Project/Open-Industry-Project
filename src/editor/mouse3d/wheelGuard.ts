// Suppress wheel zoom/scroll while the 3D mouse is actively moving the view so a driver's
// fallback scroll events cannot zoom on top of 3D mouse navigation. Only non-zero motion past
// the deadzone counts, so resting a hand on the cap leaves the mouse wheel working.

import type { Mouse3dMotion } from '../../core/mouse3d'

/** Window after the last non-zero 3D mouse motion during which wheel events are ignored. */
export const WHEEL_GUARD_MS = 150

/** True when a wheel event at `now` falls inside the suppression window. */
export function wheelSwallowed(lastMotionAt: number | null, now: number): boolean {
  return lastMotionAt !== null && now - lastMotionAt <= WHEEL_GUARD_MS
}

/** Tracks when the 3D mouse last emitted non-zero calibrated motion. */
export class WheelMotion {
  private lastMotionAt: number | null = null

  motion(m: Mouse3dMotion | null, now: number): void {
    if (m && (m.tx !== 0 || m.ty !== 0 || m.tz !== 0 || m.rx !== 0 || m.ry !== 0 || m.rz !== 0)) {
      this.lastMotionAt = now
    }
  }

  swallows(now: number): boolean {
    return wheelSwallowed(this.lastMotionAt, now)
  }
}

/** Capture-phase window wheel guard; returns a cleanup callback. */
export function installWheelGuard(motion: WheelMotion): () => void {
  const onWheel = (e: WheelEvent): void => {
    if (!motion.swallows(performance.now())) return
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  window.addEventListener('wheel', onWheel, { capture: true, passive: false })
  return () => window.removeEventListener('wheel', onWheel, { capture: true })
}
