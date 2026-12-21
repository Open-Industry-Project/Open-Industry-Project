export const SENSITIVITY = (0.25 * Math.PI) / 180
/** touch look is a finger-drag in CSS pixels, swept a touch faster than the mouse so a
 *  thumb-flick across a phone covers a useful turn without lifting */
export const TOUCH_SENSITIVITY = (0.35 * Math.PI) / 180
export const PITCH_LIMIT = (89 * Math.PI) / 180

// pilot character: a 1.8 m capsule (radius 0.3), roughly an adult, with the
// head camera at y = 1.6 (the eye), measured up from the feet: an average adult's eye height
export const PILOT_EYE_HEIGHT = 1.6
export const MOVE_SPEED = 3.5
/** walking speed while Shift is held, m/s. A long line is 50 to 100 m, about half a minute at a walk. */
export const SPRINT_SPEED = 7
export const GRAVITY = 16
export const RADIUS = 0.3
export const STEP_HEIGHT = 0.3
export const SKIN = 0.05
/**
 * heights above the feet the wall rays sample (shin / knee / waist / chest). The
 * shin ray is what lets the feet feel a ~0.3 m conveyor side guard or other low
 * obstacle; a hit there is only a wall if it isn't a climbable step (see isStepUp).
 */
export const WALL_SAMPLES = [0.12, 0.4, 0.9, 1.4]
/** a near-vertical hit is floor/ceiling, handled by the ground probe, not a wall */
export const WALL_NORMAL_MIN_XZ = 0.4
/** probe this far past a hit face to see if there's a tread to step onto (clears a thin guard rail) */
export const STEP_PROBE_AHEAD = 0.12
/** a "step" whose far floor sits this low above the feet is really a flush floor with a curb -> block it */
export const STEP_MIN_RISE = 0.05
/**
 * How fast the eye follows the feet up or down a step (m/s), and the lag at which it starts
 * catching up faster than that. The feet move a whole riser at a time. These values turn that
 * staircase into a ramp for the camera without moving the body (see settleView). A constant rate
 * makes a flight look like a straight climb, so the base is just above the ~2.2 m/s a walk up the
 * stock flight needs. The 1/tau term only takes over for a lag no stair produces (a tall single
 * step, a teleport).
 */
export const VIEW_CATCH_UP = 2.4
export const VIEW_CATCH_UP_TAU = 0.09
/**
 * The ground is the highest surface under the feet's footprint, not a single
 * point: the capsule has width, so it bridges a narrow dip the way real feet do.
 * This is what keeps the pilot level across a belt-to-belt seam, where each belt
 * wraps down around its end drum and leaves a shallow valley the centre ray alone
 * would fall into. Unit offsets (centre + an 8-point ring), scaled by the radius.
 */
export const GROUND_SAMPLE_R = 0.7 * RADIUS
const D = Math.SQRT1_2
export const GROUND_SAMPLES: readonly [number, number][] = [
  [0, 0],
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [D, D], [-D, D], [D, -D], [-D, -D],
]
