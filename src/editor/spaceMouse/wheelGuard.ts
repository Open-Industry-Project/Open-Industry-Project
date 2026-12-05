// While the cap moves, 3Dconnexion's driver (Windows) also sends mouse-wheel events to the page: measured, every wheel
// event came while the device's own motion was off zero. The wheel zooms the view and scrolls a panel, so a driver
// user would zoom twice. Wheel events are swallowed app-wide for a short time after the device last read off zero.
// Installed by the device code (device.ts), so a page with no 3D mouse never has the listener.

/** a wheel event this long after the device last read off zero still counts as the driver's */
export const WHEEL_GUARD_MS = 150

/** Pure: whether a wheel event at `now` falls in the window after the device's last motion. */
export function wheelSwallowed(lastMotionAt: number | null, now: number): boolean {
  return lastMotionAt !== null && now - lastMotionAt <= WHEEL_GUARD_MS
}

/** When the device last read off zero, from the same raw axes that go to the view. */
export class WheelMotion {
  private lastMotionAt: number | null = null

  /** one reading of the raw axes */
  motion(raw: ArrayLike<number>, now: number): void {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== 0) {
        this.lastMotionAt = now
        return
      }
    }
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
