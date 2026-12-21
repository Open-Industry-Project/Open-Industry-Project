import { stepAxis, type Axis } from './motionAxis'

const WIDTH = 13

/** Fixed at rig creation or channel attachment. Each row exposes the motion
 * kernel's Axis interface without copying samples in and out on every tick. */
export class MotionRows {
  private readonly data: Float64Array
  private next = 0

  constructor(count: number) {
    this.data = new Float64Array(count * WIDTH)
  }

  add(initial: Axis): MotionRow {
    const start = this.next
    if (start >= this.data.length) throw new RangeError('No free motion row')
    this.next += WIDTH
    return new MotionRow(this.data.subarray(start, this.next), initial)
  }
}

class MotionRow implements Axis {
  readonly cfg: Axis['cfg']
  state: Axis['state']
  powered: boolean
  homed: boolean
  error: Axis['error']
  mode: Axis['mode']
  stopHeld: boolean
  plan: Axis['plan']
  queue: Axis['queue']
  outcomes: Axis['outcomes']

  constructor(private readonly data: Float64Array, initial: Axis) {
    this.cfg = { ...initial.cfg }
    this.state = initial.state
    this.powered = initial.powered
    this.homed = initial.homed
    this.error = initial.error
    this.mode = initial.mode
    this.stopHeld = initial.stopHeld
    this.plan = initial.plan
    this.queue = initial.queue.slice()
    this.outcomes = initial.outcomes.slice()
    data.set([initial.x, initial.v, initial.a, initial.dec, initial.px, initial.pv, initial.pa, initial.t, initial.goal, initial.homing, initial.cmd, initial.doneCmd, initial.nextId])
  }

  get x(): number { return this.data[0]! }
  set x(value: number) { this.data[0] = value }
  get v(): number { return this.data[1]! }
  set v(value: number) { this.data[1] = value }
  get a(): number { return this.data[2]! }
  set a(value: number) { this.data[2] = value }
  get dec(): number { return this.data[3]! }
  set dec(value: number) { this.data[3] = value }
  get px(): number { return this.data[4]! }
  set px(value: number) { this.data[4] = value }
  get pv(): number { return this.data[5]! }
  set pv(value: number) { this.data[5] = value }
  get pa(): number { return this.data[6]! }
  set pa(value: number) { this.data[6] = value }
  get t(): number { return this.data[7]! }
  set t(value: number) { this.data[7] = value }
  get goal(): number { return this.data[8]! }
  set goal(value: number) { this.data[8] = value }
  get homing(): number { return this.data[9]! }
  set homing(value: number) { this.data[9] = value }
  get cmd(): number { return this.data[10]! }
  set cmd(value: number) { this.data[10] = value }
  get doneCmd(): number { return this.data[11]! }
  set doneCmd(value: number) { this.data[11] = value }
  get nextId(): number { return this.data[12]! }
  set nextId(value: number) { this.data[12] = value }

  /** The channel configures both rows together. Plans and individual history
   * entries are immutable. Each row needs its own mutable lists. */
  copyState(source: MotionRow): void {
    this.data.set(source.data)
    this.state = source.state
    this.powered = source.powered
    this.homed = source.homed
    this.error = source.error
    this.mode = source.mode
    this.stopHeld = source.stopHeld
    this.plan = source.plan
    if (this.queue.length || source.queue.length) copyList(this.queue, source.queue)
    // History only appends new tuples and drops old ones. The same last tuple
    // means neither row has recorded an outcome since the last copy.
    const n = source.outcomes.length
    if (this.outcomes.length !== n || (n && this.outcomes[n - 1] !== source.outcomes[n - 1])) {
      copyList(this.outcomes, source.outcomes)
    }
  }
}

function copyList<T>(dest: T[], source: T[]): void {
  for (let i = 0; i < source.length; i++) dest[i] = source[i]!
  dest.length = source.length
}

/** Servo handles refer to their original rows, so restore each row in place. */
export function captureServo(axis: Axis) {
  const saved = new MotionRows(1).add(axis)
  return (target: Axis) => {
    if (!(target instanceof MotionRow)) throw Error('Missing servo row')
    target.copyState(saved)
  }
}

/** A released stop can still need one transition without a running profile. */
export function advanceMotion(axis: Axis, dt: number): void {
  if (axis.mode !== 'none' || (axis.state === 'stopping' && !axis.stopHeld)) stepAxis(axis, dt)
}
