import { approach } from './jointMotion'

const CURRENT = 0
const START = 1

/** One signed drive per part. Repeated commands in a tick sample from the
 * same starting speed so init and react together cannot advance it twice. */
export class SpeedRamp {
  private readonly speeds = new Float64Array(2).fill(NaN)
  needsTick = false

  begin(): void {
    this.speeds[START] = this.speeds[CURRENT]!
    this.needsTick = false
  }

  sample(target: number, rated: number, accel: number, decel: number, initial: number, dt: number): number {
    const speeds = this.speeds
    if (!Number.isFinite(target) || !Number.isFinite(rated) || !Number.isFinite(accel) ||
        !Number.isFinite(decel) || !Number.isFinite(initial) || !Number.isFinite(dt)) {
      return Number.isNaN(speeds[CURRENT]) ? 0 : speeds[CURRENT]!
    }
    if (Number.isNaN(speeds[START])) speeds[START] = initial
    const speed = rampSample(speeds[START]!, target, rated, accel, decel, dt)
    speeds[CURRENT] = speed
    this.needsTick = speed !== target
    return speed
  }
}

export function rampSample(speed: number, target: number, rated: number, accel: number, decel: number, dt: number): number {
  let want = target
  // Braking takes the whole tick. Instant braking can reverse on this tick.
  if (want * speed < 0) {
    if (decel > 0) want = 0
    else speed = 0
  }
  const seconds = Math.abs(want) > Math.abs(speed) ? accel : decel
  return seconds > 0 && rated > 0 ? approach(speed, want, (rated / seconds) * dt) : want
}
