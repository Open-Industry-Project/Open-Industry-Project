import { growColumn } from './componentColumn'
import type { DriveOp } from './componentProgram'

/** Drives attached together can share a ramp. A later attachment must start
 * independently of a ramp that may already be moving. */
function rampKey(s: DriveOp, speed: number) {
  // JSON folds signed zero. Keep its sign where it can reach a frame.
  return JSON.stringify([s.setpoint, s.run, s.runFrom, s.authored, Object.is(s.authored, -0), s.rated,
    s.accelTime, s.decelTime, s.unit, s.sign, speed, Object.is(speed, -0),
    s.speedParam, s.fpmSpeedParam, s.fpm && s.surface === 'roller'])
}

/** Rebuild attachment order after a structural edit. Only new groups need
 * coefficients and signal bindings. Surviving groups keep their row numbers. */
export class DriveIR {
  private readonly slots = new Map<DriveOp, number>()
  private readonly retained = new WeakMap<DriveOp, number>()
  private readonly free: number[] = []
  readonly added: number[] = []
  readonly removed: number[] = []
  readonly first: number[] = []
  ramp = new Uint32Array(0)
  next = new Int32Array(0)
  private previous = new Int32Array(0)
  attachment = new Uint32Array(0)
  authored = new Float64Array(0)
  rated = new Float64Array(0)
  accel = new Float64Array(0)
  decel = new Float64Array(0)
  unit = new Float64Array(0)
  speed = new Float64Array(0)

  rowOf(spec: DriveOp): number { return this.slots.get(spec)! }

  driveSpeed(spec: DriveOp): number | undefined {
    const row = this.slots.get(spec)
    return row === undefined ? this.retained.get(spec) : this.speed[row]
  }

  startDrive(spec: DriveOp, speed: number): void {
    this.retained.set(spec, speed)
  }

  reconcile(specs: readonly DriveOp[], order: number[], groupsAtCheckpoint?: Uint32Array): void {
    this.added.length = this.removed.length = 0
    const live = new Set(specs)
    const used = new Set<number>()
    for (const [spec, row] of this.slots) {
      if (live.has(spec)) used.add(row)
      else {
        this.retained.set(spec, this.speed[row]!)
        this.slots.delete(spec)
      }
    }
    for (let row = 0; row < this.first.length; row++) {
      if (this.first[row] === -1) continue
      if (!used.has(row)) {
        this.removed.push(row)
        this.free.push(row)
      }
      this.first[row] = -1
    }
    this.ramp = new Uint32Array(specs.length)
    this.next = new Int32Array(specs.length)
    this.previous = new Int32Array(specs.length)
    this.attachment = Uint32Array.from(order)
    const groups = new Map<string, number>()
    for (let i = 0; i < specs.length; i++) this.link(i, specs[i]!, groups, groupsAtCheckpoint?.[i])
  }

  /** Detach an edited member in constant time even on a line with one shared
   * command. Feedback-only edits keep the same ramp and subscriptions. */
  patch(specs: readonly DriveOp[], changes: ReadonlyMap<number, DriveOp>): void {
    this.added.length = this.removed.length = 0
    const groups = new Map<string, number>()
    for (const [i, spec] of changes) {
      const old = specs[i]!
      const row = this.ramp[i]!
      this.slots.delete(old)
      if (rampKey(old, this.speed[row]!) === rampKey(spec, this.retained.get(spec) ?? NaN)) {
        this.slots.set(spec, row)
        continue
      }
      const previous = this.previous[i]!, next = this.next[i]!
      if (previous >= 0) this.next[previous] = next
      else this.first[row] = next
      if (next >= 0) this.previous[next] = previous
      if (this.first[row] === -1) {
        this.removed.push(row)
        this.free.push(row)
      }
      this.link(i, spec, groups)
    }
  }

  private link(i: number, spec: DriveOp, groups: Map<string, number>, savedGroup?: number): void {
    let row = this.slots.get(spec)
    if (row === undefined) {
      const speed = this.retained.get(spec) ?? NaN
      // A local command belongs to one placement even if several publish the same tag.
      const key = spec.runFrom ? undefined : savedGroup === undefined ? rampKey(spec, speed) : String(savedGroup)
      if (key !== undefined) row = groups.get(key)
      if (row === undefined) {
        row = this.allocate(spec, speed)
        if (key !== undefined) groups.set(key, row)
      }
      this.slots.set(spec, row)
    }
    this.ramp[i] = row
    const first = this.first[row]!
    if (first >= 0) this.previous[first] = i
    this.previous[i] = -1
    this.next[i] = first
    this.first[row] = i
  }

  private allocate(spec: DriveOp, speed: number): number {
    const row = this.free.pop() ?? this.first.length
    if (row === this.speed.length) {
      const n = Math.max(16, row * 2)
      this.authored = growColumn(this.authored, n)
      this.rated = growColumn(this.rated, n)
      this.accel = growColumn(this.accel, n)
      this.decel = growColumn(this.decel, n)
      this.unit = growColumn(this.unit, n)
      this.speed = growColumn(this.speed, n)
    }
    this.first[row] = -1
    this.authored[row] = spec.authored
    this.rated[row] = spec.rated
    this.accel[row] = spec.accelTime
    this.decel[row] = spec.decelTime
    this.unit[row] = spec.unit
    this.speed[row] = speed
    this.added.push(row)
    return row
  }
}
