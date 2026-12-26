export const SENSITIVITY = (0.25 * Math.PI) / 180
/** touch look is a finger-drag in CSS pixels, swept a touch faster than the mouse so a
 *  thumb-flick across a phone covers a useful turn without lifting */
export const TOUCH_SENSITIVITY = (0.35 * Math.PI) / 180
export const PITCH_LIMIT = (89 * Math.PI) / 180

// pilot character: a 1.8 m capsule (radius 0.3), roughly an adult, with the
// head camera at y = 1.6 (the eye), measured up from the feet: an average adult's eye height
export const PILOT_EYE_HEIGHT = 1.6
export const MOVE_SPEED = 3.5
/**
 * The third-person camera, metres from the eye: back along the look, up, and to the right, so the crosshair is
 * beside the figure and not on it.
 */
export const BOOM_BACK = 3.3
export const BOOM_UP = 0.25
export const BOOM_RIGHT = 0.6
/**
 * With no room beside the person (a rack aisle) the camera goes straight behind them, this much higher so the
 * crosshair clears the head. Room is looked for along lines this far to the right of the eye. They are closer together
 * than an upright is wide, and longer than a rack bay, so an open rack counts as no room wherever the person is in it.
 */
export const BOOM_CENTRED_UP = 0.3
export const BOOM_SIDE_LINES = [0.42, 0.49, 0.56, 0.63, 0.7]
export const BOOM_SIDE_AHEAD = 0.3
export const BOOM_SIDE_TAU = 0.25
/** how far the camera stays off whatever it backs into, and half the width of the space it needs */
export const BOOM_MARGIN = 0.2
export const BOOM_HALF = 0.15
/** Time constants of the camera moving in and back out, s. In is quick, since something is in the way, but not at
 *  once: turning past a row of rack uprights would otherwise jump the view by metres in one frame. */
export const BOOM_IN_TAU = 0.05
export const BOOM_OUT_TAU = 0.2
/** with the camera closer to the head than this the figure would fill the view, so it is not drawn */
export const BOOM_SHOW_FIGURE = 0.8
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
/**
 * Headroom. A ray goes up from HEAD_FROM above the feet at points this far ahead of the middle of the body and to the
 * sides, so anything lower than the person stops them. Below HEAD_FROM the wall rays do the work.
 */
export const HEAD_FROM = 1
export const HEAD_AHEAD = 0.15
export const HEAD_SIDES = [-0.12, 0, 0.12]
/** the path is tested at least this often, m, so a fast step does not carry the head past a thin beam */
export const HEAD_EVERY = 0.12
/** how long the clearance stays shown after the person was stopped by it, ms */
export const HEADROOM_SHOWN = 1500
/** A carried box this far behind the hands is caught on something, and the person stops too. Above the distance the
 *  box trails by at the carrying pace. */
export const CARRY_CAUGHT = 0.3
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
