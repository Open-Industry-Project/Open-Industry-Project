// Turn the camera onto a recorded point (an event, a box at a replayed moment) the way a person would: keep the
// direction they are looking from, so the move reads as a pan and not a jump to another side, and keep their distance
// within a range that shows a single box.
import type { IRenderView } from '../../render/api'

/** A view zoomed far out still arrives close enough to see a box, and a close view is not pushed back. */
export const AIM_NEAR = 1.5
export const AIM_FAR = 6

export function aimCameraAt(view: Pick<IRenderView, 'restingPose' | 'setCameraPose'>, at: readonly [number, number, number]): void {
  const [tx, ty, tz] = at
  const now = view.restingPose()
  let dx = now.px - now.tx, dy = now.py - now.ty, dz = now.pz - now.tz
  let distance = Math.hypot(dx, dy, dz)
  if (distance < 1e-6) {
    dx = 2; dy = 1.6; dz = 2
    distance = Math.hypot(dx, dy, dz)
  }
  const k = Math.min(Math.max(distance, AIM_NEAR), AIM_FAR) / distance
  view.setCameraPose({ tx, ty, tz, px: tx + dx * k, py: ty + dy * k, pz: tz + dz * k })
}
