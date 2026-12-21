// The pose of a part dropped onto a surface: resting on it (surfaceRestPose), or turned onto its normal while
// Alt is held (surfaceAlignPose).

import type { PartInstance } from '../types'
import { rustSurfaceAlignPose, rustSurfaceRestPose } from '../geometry/partGeometryKernel'
import { partFootprint } from '../parts/partGeometry'
import type { SnapPose } from './snapFeatures'

/**
 * Rest `moving` at its current orientation so its lowest-reaching footprint corner touches the plane
 * {point, normal} - the no-penetration seat for the editor's plain drop onto a conveying surface,
 * corrected to the physics-true plane. Unlike {@link surfaceAlignPose} this changes no rotation: on a flat
 * belt the underside sits exactly flush; on an inclined bed a level box touches corner-first (never
 * buried into the slope, which would pop at Run) and settles flat naturally when the sim starts.
 */
export function surfaceRestPose(
  moving: PartInstance,
  point: [number, number, number],
  normal: [number, number, number],
): [number, number, number] {
  return rustSurfaceRestPose(
    partFootprint(moving),
    [moving.rotationX ?? 0, moving.rotationY, moving.rotationZ ?? 0],
    point,
    normal,
  )
}

/**
 * Explicit surface alignment - the pure core of the editor's Shift+G + Alt face snap. Pose `moving` so it backs
 * onto the surface under the cursor: its footprint box touches the surface plane at the picked point
 * (`position = pick + normal × support`), at the picked height. No policy: any mover, any surface (a wall, a
 * cabinet flank, an inclined roller bed); the held key is the intent.
 *
 * `alignAxis` (0=+X, 1=+Y, 2=+Z, 3=−X, 4=−Y, 5=−Z; default 1) picks which local axis turns onto the normal. The
 * alignment replaces the orientation with the canonical aligned basis (remaining twist least-rolled toward
 * world-up, Gram-Schmidt), so a box Alt-dropped on a 15° bed lies flat; releasing Alt restores the part's pose, and
 * `extraYaw` (scroll-to-rotate) spins about world Y on top. Expressed as the scene's YXZ euler (rotationY +
 * optional rotationX/rotationZ, the tilt fields planar systems ignore).
 */
export function surfaceAlignPose(
  moving: PartInstance,
  point: [number, number, number],
  normal: [number, number, number],
  alignAxis: number,
  extraYaw: number,
): SnapPose {
  return rustSurfaceAlignPose(partFootprint(moving), point, normal, alignAxis, extraYaw)
}
