import { apply, cross, dot, fromTRS, minus, mul, plus, times, unit } from '../../core/geometry/affine'
import { qFromAxisAngle, type Vec3 } from '../../core/rig/rigPose'

/** Joint heights and bone lengths of the standing figure, metres. */
export const ANKLE = 0.09
export const THIGH = 0.42
export const SHIN = 0.41
export const HIP = 0.915
export const HIP_HALF = 0.09
export const SHOULDER = 1.405
export const SHOULDER_HALF = 0.186
export const UPPER_ARM = 0.29
export const NECK = 1.47
/** from the elbow to the middle of the palm */
const PALM = 0.31

/** What the hands hold, in the figure's own frame: the middle of the box, and half its width and depth. */
export interface Grip { at: Vec3; halfWidth: number; halfDepth: number }

/** The leg is never quite straight, so the knee knows which way to bend. */
const LEG = THIGH + SHIN - 0.005
/** the farthest a planted foot travels under the body, metres */
const STANCE = 0.72
const TOE = 0.13
/** how much of the legs' turn the upper body makes. The rest shows at the waist. */
const TRUNK_FOLLOWS = 0.72
const SPEED_TAU = 0.1
const TURN_TAU = 0.12

type Mat = readonly number[]
const at = (x: number, y: number, z: number, axis: Vec3 = [1, 0, 0], angle = 0): Mat =>
  fromTRS([x, y, z], qFromAxisAngle(axis, angle), [1, 1, 1])
const X: Vec3 = [1, 0, 0], Y: Vec3 = [0, 1, 0], Z: Vec3 = [0, 0, 1]
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const smooth = (u: number) => u * u * (3 - 2 * u)

/** One matrix for each moving piece, in the figure's own frame: feet at the origin, facing -Z. Pairs are left, right. */
export interface FigurePose {
  head: Mat
  torso: Mat
  hips: Mat
  thighs: Mat[]
  shins: Mat[]
  boots: Mat[]
  arms: Mat[]
  forearms: Mat[]
}

/** The distance covered by two steps, and the part of it each foot is on the floor for. */
function cycle(speed: number) {
  const length = 0.8 + 0.45 * speed
  return { length, duty: Math.min(0.62, STANCE / length) }
}

/** Where a foot is in its step: metres ahead of the hip, metres off its standing height, and its pitch (toe up). */
function foot(phase: number, speed: number) {
  const { length, duty } = cycle(speed)
  const travel = length * duty
  if (phase < duty) {
    const u = phase / duty
    const off = Math.max(0, (u - 0.6) / 0.4) ** 2 * 0.6
    const land = Math.max(0, 1 - u / 0.15) * 0.2
    return { ahead: travel * (0.5 - u), lift: TOE * Math.sin(off), pitch: land - off }
  }
  const u = (phase - duty) / (1 - duty)
  const high = Math.min(0.22, 0.05 + 0.04 * speed)
  return {
    ahead: travel * (smooth(u) - 0.5),
    lift: TOE * Math.sin(0.6) * (1 - u) ** 2 + high * Math.sin(Math.PI * u),
    pitch: 0.2 * u * u - 0.6 * (1 - u) ** 2,
  }
}

/** A bone hanging from `from` toward `to`, its width kept across the body. */
function bone(from: Vec3, to: Vec3): Mat {
  const y = unit(minus(from, to))
  const x = unit(minus(X, times(y, dot(X, y))))
  const z = cross(x, y)
  return [...x, 0, ...y, 0, ...z, 0, ...from, 1]
}

/** The upper arm and forearm that put the palm at `to`, or as near as the arm goes, with the elbow down and out. */
function reachFor(shoulder: Vec3, to: Vec3, side: number): [Mat, Mat] {
  const away = minus(to, shoulder)
  const length = Math.max(0.1, Math.min(UPPER_ARM + PALM - 0.005, Math.hypot(...away)))
  const along = unit(away)
  const hint: Vec3 = [side * 0.5, -1, 0.35]
  const out = unit(minus(hint, times(along, dot(hint, along))))
  const x = (UPPER_ARM ** 2 + length ** 2 - PALM ** 2) / (2 * length)
  const elbow = plus(shoulder, plus(times(along, x), times(out, Math.sqrt(Math.max(0, UPPER_ARM ** 2 - x * x)))))
  return [bone(shoulder, elbow), bone(elbow, plus(shoulder, times(along, length)))]
}

/** Walking and running, paced by the distance covered, so a foot on the floor stays where it was put. */
export class Gait {
  private phase = 0
  private speed = 0
  /** the way the legs face, from the way the body faces */
  private legs = 0
  private backward = false
  private hold = 0
  private grip?: Grip

  /** Advance by a step of `dx`, `dz` metres in the world, for a body facing `yaw`. */
  step(dt: number, dx: number, dz: number, yaw: number, grip?: Grip) {
    if (dt <= 0) return
    const distance = Math.hypot(dx, dz)
    const ease = 1 - Math.exp(-dt / SPEED_TAU)
    this.speed += (distance / dt - this.speed) * ease
    if (this.speed < 1e-3) this.speed = 0
    this.hold += (Number(!!grip) - this.hold) * ease
    this.grip = grip ?? this.grip
    let turn = 0
    if (distance > 1e-5) {
      turn = wrap(Math.atan2(-dx, -dz) - yaw)
      // Past sideways the legs walk backward instead of turning farther. The margin keeps a sideways walk from
      // changing its mind each frame.
      this.backward = Math.abs(turn) > Math.PI / 2 + (this.backward ? -0.1 : 0.1)
      if (this.backward) turn = wrap(turn + Math.PI)
      this.phase = (this.phase + (this.backward ? -1 : 1) * distance / cycle(this.speed).length + 1) % 1
    }
    this.legs += (turn - this.legs) * (1 - Math.exp(-dt / TURN_TAU))
  }

  /** The pose now. `look` is the pitch of the look, up positive. */
  pose(look = 0): FigurePose {
    const v = this.speed
    const walk = Math.min(1, v / 0.8)
    const feet = [0, 0.5].map((offset) => {
      const f = foot((this.phase + offset) % 1, v)
      return { ahead: f.ahead * walk, lift: f.lift * walk, pitch: f.pitch * walk }
    })
    const hip = Math.min(HIP, ...feet.map((f) => ANKLE + f.lift + Math.sqrt(LEG * LEG - f.ahead * f.ahead)))
    const lower = at(0, 0, 0, Y, this.legs)
    const swing = (feet[0]!.ahead - feet[1]!.ahead) / STANCE
    // bending to a low box
    const stoop = this.grip ? Math.max(0, Math.min(0.9, 1.2 * (1.1 - this.grip.at[1]))) * this.hold : 0
    const lean = -0.025 * v * (this.backward ? -0.4 : 1) - stoop
    const twist = this.legs * TRUNK_FOLLOWS + swing * 0.09 * (1 - this.hold)
    const trunk = mul(at(0, hip, 0, Y, twist), at(0, 0, 0, X, lean))
    // the waist is between the two, so neither the vest nor the thighs turn far from it
    const pose: FigurePose = {
      hips: mul(at(0, hip, 0, Y, (this.legs + twist) / 2), at(0, 0, 0, X, lean / 2)),
      torso: trunk,
      // the head keeps facing where the person looks, whatever the trunk does
      head: mul(mul(trunk, at(0, NECK - HIP, 0, Y, -twist)), at(0, 0, 0, X, look * 0.6 - lean)),
      thighs: [], shins: [], boots: [], arms: [], forearms: [],
    }
    for (const [i, side] of [-1, 1].entries()) {
      const f = feet[i]!
      const drop = hip - ANKLE - f.lift
      const reach = Math.min(LEG, Math.hypot(f.ahead, drop))
      const toward = Math.atan2(f.ahead, drop)
      const thigh = toward + Math.acos((THIGH ** 2 + reach ** 2 - SHIN ** 2) / (2 * THIGH * reach))
      const shin = toward - Math.acos((SHIN ** 2 + reach ** 2 - THIGH ** 2) / (2 * SHIN * reach))
      const knee: Vec3 = [side * HIP_HALF, hip - THIGH * Math.cos(thigh), -THIGH * Math.sin(thigh)]
      pose.thighs.push(mul(lower, at(side * HIP_HALF, hip, 0, X, thigh)))
      pose.shins.push(mul(lower, at(...knee, X, shin)))
      pose.boots.push(mul(lower, at(side * HIP_HALF, knee[1] - SHIN * Math.cos(shin), knee[2] - SHIN * Math.sin(shin), X, f.pitch)))

      const free = 1 - this.hold
      const back = side * swing * (0.32 + 0.06 * v)
      const arm = mul(mul(trunk, at(side * SHOULDER_HALF, SHOULDER - HIP, 0, Z, side * 0.09)),
        at(0, 0, 0, X, back * free))
      const forearm = mul(arm, at(0, -UPPER_ARM, 0, X, 0.18 + Math.min(1.2, 0.26 * v) * free))
      if (this.grip && this.hold > 0.01) {
        const { at: box, halfWidth, halfDepth } = this.grip
        // palms on the sides, nearer than the middle of a deep box
        const palm: Vec3 = [box[0] + side * (halfWidth + 0.02), box[1], box[2] + Math.max(0, halfDepth - 0.12)]
        const swinging = apply(forearm, [0, -PALM, 0]) as Vec3
        const [upper, fore] = reachFor(apply(arm, [0, 0, 0]) as Vec3, plus(times(swinging, free), times(palm, this.hold)), side)
        pose.arms.push(upper)
        pose.forearms.push(fore)
      } else {
        pose.arms.push(arm)
        pose.forearms.push(forearm)
      }
    }
    return pose
  }
}
