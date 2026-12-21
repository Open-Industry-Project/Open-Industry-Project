import type { ConveyorMotion } from '../core/frame'
import type { DriveOp } from '../core/parts/componentProgram'
import type { DriveIR } from '../core/parts/driveIR'
import { geometry } from '../core/cargoGeometry'

const origin = Object.freeze({ time: 0, travel: 0, distance: 0, reverse: false })
const reversed = Object.freeze({ ...origin, reverse: true })

/** A speed takes effect at the start of its physics step. Retained frames
 * keep the previous command, even across several changes between draws. */
export function conveyorMotion(last: ConveyorMotion | undefined, previous: number, speed: number, time: number): ConveyorMotion {
  if (!time) return speed < 0 ? reversed : origin
  const start = last ?? origin
  const delta = previous * (time - start.time)
  return { time, travel: start.travel + delta, distance: start.distance + Math.abs(delta), reverse: (speed || previous) < 0 }
}

/** Signed speed, running, feedback and imperial readout are shared by every
 * attachment on the ramp, including a mixed device woken by another input. */
export class DriveOutputs {
  private rows = new Float64Array(0)

  sample(ir: DriveIR, specs: readonly DriveOp[], count: number, sampled?: Uint32Array): void {
    if (!count) return
    if (this.rows.length < ir.speed.length * 4) {
      const next = new Float64Array(ir.speed.length * 4)
      next.set(this.rows)
      this.rows = next
    }
    const d = geometry.data(4 * count)
    for (let j = 0; j < count; j++) {
      const row = sampled ? sampled[j]! : j
      const spec = specs[ir.first[row]!]
      if (!spec) continue
      d[4*j] = ir.speed[row]!
      d[4*j+1] = spec.sign
      d[4*j+2] = spec.rated
      d[4*j+3] = spec.unit
    }
    geometry.wasm.drive_samples()
    for (let j = 0; j < count; j++) {
      const at = (sampled ? sampled[j]! : j) * 4
      this.rows[at] = d[4*j]!
      this.rows[at+1] = d[4*j+1]!
      this.rows[at+2] = d[4*j+2]!
      this.rows[at+3] = d[4*j+3]!
    }
  }

  speed(row: number) { return this.rows[4*row]! }
  moving(row: number) { return this.rows[4*row+1]! }

  /** Keep published readouts stable when a beam or joint wakes a settled drive. */
  readout(row: number, spec: DriveOp, values: Record<string, number | boolean>): Record<string, number | boolean> {
    const metric = !spec.fpm || spec.surface === 'roller'
    const v = this.speed(row), fpm = this.rows[4*row+3]!
    if ((!metric || Object.is(values[spec.speedParam], v)) &&
        (!spec.fpm || Object.is(values[spec.fpmSpeedParam!], Number.isFinite(fpm) ? fpm : undefined))) return values
    const next = { ...values }
    if (spec.fpm) {
      if (Number.isFinite(fpm)) next[spec.fpmSpeedParam!] = fpm
      else delete next[spec.fpmSpeedParam!]
    }
    if (metric) next[spec.speedParam] = v
    return next
  }

  tags(row: number, spec: DriveOp, tags: Record<string, number | boolean | string>): void {
    if (spec.running) tags[spec.running] = !!this.moving(row)
    if (spec.velocity) {
      const feedback = this.rows[4*row+2]!
      if (Number.isFinite(feedback)) tags[spec.velocity] = feedback
    }
  }
}
