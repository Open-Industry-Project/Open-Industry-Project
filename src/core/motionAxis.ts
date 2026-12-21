// Thin TypeScript adapter over the Rust single-axis trapezoidal motion kernel (engine/axis/src/motion_axis.rs).

import { coreWasmModule } from './wasmStore'

/** PLCopen axis states, spelled as this kernel reports them. */
export type AxisState = 'disabled' | 'standstill' | 'homing' | 'discrete' | 'continuous' | 'stopping' | 'errorStop'

/** Why a command was refused, or why the axis went to ErrorStop. 0 = none. */
export const AXIS_ERROR = {
  none: 0,
  /** a motion command while the axis is not powered */
  notPowered: 1,
  /** a motion command while the axis is in ErrorStop: reset first */
  inErrorStop: 2,
  /** a motion command while a stop is held */
  stopActive: 3,
  /** a target that is not a number */
  targetOutOfRange: 4,
  /** a velocity / acceleration / deceleration that is not a finite positive number */
  badDynamics: 5,
  /** the axis would have crossed a software limit, and braked short of it */
  limitReached: 6,
  /** a reset or home while the axis is still moving */
  stillMoving: 7,
} as const
export type AxisErrorId = (typeof AXIS_ERROR)[keyof typeof AXIS_ERROR]

export interface AxisConfig {
  min: number
  max: number
  maxVelocity: number
  maxAccel: number
  maxDecel?: number
  limitDecel?: number
  modulo?: number
  tolerance?: number
  homingTicks?: number
}

export interface MoveDynamics {
  velocity: number
  accel?: number
  decel?: number
  buffered?: boolean
}

interface Queued {
  id: number
  kind: 'absolute' | 'relative' | 'velocity'
  p: number
  d: MoveDynamics
  direction: ModuloDirection
}

/** Which way a modulo axis goes to an absolute target. A linear axis ignores it. */
export type ModuloDirection = 'shortest' | 'positive' | 'negative' | 'current'

interface Phase {
  dur: number
  a: number
}

export interface Axis {
  readonly cfg: { min: number; max: number; maxVelocity: number; maxAccel: number; maxDecel: number; limitDecel: number; modulo: number; tolerance: number; homingTicks: number }
  x: number
  v: number
  a: number
  dec: number
  state: AxisState
  powered: boolean
  homed: boolean
  error: AxisErrorId
  cmd: number
  doneCmd: number
  nextId: number
  queue: Queued[]
  outcomes: Array<[number, boolean]>
  mode: 'none' | 'position' | 'velocity' | 'follow' | 'brake' | 'home'
  plan: Phase[]
  px: number
  pv: number
  pa: number
  t: number
  goal: number
  homing: number
  stopHeld: boolean
}

interface AxisWasm {
  memory: { buffer: ArrayBuffer }
  ma_buf(len: number): number
  ma_ptr(): number
  ma_len(): number
  ma_power(on: number): void
  ma_reset(): number
  ma_move_absolute(pos: number, vel: number, acc: number, dec: number, flags: number, dir: number): number
  ma_move_relative(dist: number, vel: number, acc: number, dec: number, flags: number): number
  ma_move_velocity(vel: number, acc: number, dec: number, flags: number): number
  ma_follow(setpoint: number): number
  ma_halt(decel: number, hasDecel: number): number
  ma_stop(decel: number, hasDecel: number): number
  ma_release_stop(): void
  ma_home(pos: number): number
  ma_step(dt: number): void
}

declare const WebAssembly: {
  Instance: new (module: object) => { exports: AxisWasm }
}

let cachedWasm: AxisWasm | undefined
function wasm(): AxisWasm {
  return (cachedWasm ??= new WebAssembly.Instance(coreWasmModule('axis')).exports)
}

const STATES: readonly AxisState[] = ['disabled', 'standstill', 'homing', 'discrete', 'continuous', 'stopping', 'errorStop']
const MODES: readonly Axis['mode'][] = ['none', 'position', 'velocity', 'follow', 'brake', 'home']
const DIRS: readonly ModuloDirection[] = ['shortest', 'positive', 'negative', 'current']
const KINDS: readonly Queued['kind'][] = ['absolute', 'relative', 'velocity']

const stateCode = (s: AxisState): number => STATES.indexOf(s)
const modeCode = (m: Axis['mode']): number => MODES.indexOf(m)
const dirCode = (d: ModuloDirection): number => DIRS.indexOf(d)
const kindCode = (k: Queued['kind']): number => KINDS.indexOf(k)

function dynFlags(d: { accel?: number; decel?: number; buffered?: boolean }): number {
  return (d.accel !== undefined ? 1 : 0) | (d.decel !== undefined ? 2 : 0) | (d.buffered ? 4 : 0)
}

function writeAxis(w: AxisWasm, ax: Axis): void {
  const len = 31 + ax.plan.length * 2 + ax.queue.length * 8 + ax.outcomes.length * 2
  const ptr = w.ma_buf(len)
  const f = new Float64Array(w.memory.buffer, ptr, len)
  const c = ax.cfg
  f[0] = c.min; f[1] = c.max; f[2] = c.maxVelocity; f[3] = c.maxAccel; f[4] = c.maxDecel
  f[5] = c.limitDecel; f[6] = c.modulo; f[7] = c.tolerance; f[8] = c.homingTicks
  f[9] = ax.x; f[10] = ax.v; f[11] = ax.a; f[12] = ax.dec
  f[13] = ax.px; f[14] = ax.pv; f[15] = ax.pa; f[16] = ax.t; f[17] = ax.goal
  f[18] = ax.homing; f[19] = ax.cmd; f[20] = ax.doneCmd; f[21] = ax.nextId
  f[22] = stateCode(ax.state); f[23] = modeCode(ax.mode); f[24] = ax.error
  f[25] = ax.powered ? 1 : 0; f[26] = ax.homed ? 1 : 0; f[27] = ax.stopHeld ? 1 : 0
  f[28] = ax.plan.length; f[29] = ax.queue.length; f[30] = ax.outcomes.length
  let at = 31
  for (const p of ax.plan) {
    f[at++] = p.dur
    f[at++] = p.a
  }
  for (const q of ax.queue) {
    f[at++] = q.id
    f[at++] = kindCode(q.kind)
    f[at++] = q.p
    f[at++] = q.d.velocity
    f[at++] = q.d.accel ?? 0
    f[at++] = q.d.decel ?? 0
    f[at++] = dynFlags(q.d)
    f[at++] = dirCode(q.direction)
  }
  for (const o of ax.outcomes) {
    f[at++] = o[0]
    f[at++] = o[1] ? 1 : 0
  }
}

function readAxis(w: AxisWasm, ax: Axis): void {
  const len = w.ma_len()
  const f = new Float64Array(w.memory.buffer, w.ma_ptr(), len)
  ax.x = f[9]!; ax.v = f[10]!; ax.a = f[11]!; ax.dec = f[12]!
  ax.px = f[13]!; ax.pv = f[14]!; ax.pa = f[15]!; ax.t = f[16]!; ax.goal = f[17]!
  ax.homing = f[18]!; ax.cmd = f[19]!; ax.doneCmd = f[20]!; ax.nextId = f[21]!
  ax.state = STATES[f[22]!] ?? 'disabled'
  ax.mode = MODES[f[23]!] ?? 'none'
  ax.error = f[24]! as AxisErrorId
  ax.powered = f[25]! !== 0
  ax.homed = f[26]! !== 0
  ax.stopHeld = f[27]! !== 0
  const planLen = f[28]!
  const queueLen = f[29]!
  const outLen = f[30]!
  let at = 31
  const plan: Phase[] = []
  for (let i = 0; i < planLen; i++) {
    plan.push({ dur: f[at++]!, a: f[at++]! })
  }
  ax.plan = plan
  const queue: Queued[] = []
  for (let i = 0; i < queueLen; i++) {
    const id = f[at++]!
    const kind = KINDS[f[at++]!] ?? 'absolute'
    const p = f[at++]!
    const velocity = f[at++]!
    const acc = f[at++]!
    const dec = f[at++]!
    const flags = f[at++]!
    const direction = DIRS[f[at++]!] ?? 'shortest'
    const d: MoveDynamics = {
      velocity,
      ...(flags & 1 ? { accel: acc } : {}),
      ...(flags & 2 ? { decel: dec } : {}),
      ...(flags & 4 ? { buffered: true } : {}),
    }
    queue.push({ id, kind, p, d, direction })
  }
  ax.queue = queue
  const outcomes: Array<[number, boolean]> = []
  for (let i = 0; i < outLen; i++) {
    outcomes.push([f[at++]!, f[at++]! !== 0])
  }
  ax.outcomes = outcomes
}

const positive = (n: number | undefined): n is number => typeof n === 'number' && n > 0 && !Number.isNaN(n)
const wrap = (x: number, m: number) => ((x % m) + m) % m

export function createAxis(cfg: AxisConfig, position = 0): Axis {
  const maxAccel = positive(cfg.maxAccel) ? cfg.maxAccel : 1
  const maxDecel = positive(cfg.maxDecel) ? cfg.maxDecel : maxAccel
  const x = Number.isFinite(position) ? position : 0
  return {
    cfg: {
      min: Math.min(cfg.min, cfg.max),
      max: Math.max(cfg.min, cfg.max),
      maxVelocity: positive(cfg.maxVelocity) ? cfg.maxVelocity : 1,
      maxAccel,
      maxDecel,
      limitDecel: positive(cfg.limitDecel) ? cfg.limitDecel : maxDecel,
      modulo: positive(cfg.modulo) && Number.isFinite(cfg.modulo) ? cfg.modulo : 0,
      tolerance: positive(cfg.tolerance) ? cfg.tolerance : 1e-6,
      homingTicks: typeof cfg.homingTicks === 'number' && cfg.homingTicks >= 0 ? Math.floor(cfg.homingTicks) : 0,
    },
    x,
    v: 0,
    a: 0,
    dec: maxDecel,
    state: 'disabled',
    powered: false,
    homed: false,
    error: AXIS_ERROR.none,
    cmd: 0,
    doneCmd: 0,
    nextId: 0,
    queue: [],
    outcomes: [],
    mode: 'none',
    plan: [],
    px: x,
    pv: 0,
    pa: 0,
    t: 0,
    goal: x,
    homing: 0,
    stopHeld: false,
  }
}

// ---- reads ----

export const axisPosition = (ax: Axis): number => (ax.cfg.modulo ? wrap(ax.x, ax.cfg.modulo) : ax.x)
export const axisInPosition = (ax: Axis): boolean =>
  ax.v === 0 && (ax.state === 'standstill' || ax.state === 'disabled') && (ax.mode !== 'position' || Math.abs(ax.goal - ax.x) <= ax.cfg.tolerance)
const outcomeOf = (ax: Axis, id: number): boolean | undefined => {
  for (let i = ax.outcomes.length - 1; i >= 0; i--) if (ax.outcomes[i]![0] === id) return ax.outcomes[i]![1]
  return undefined
}
export const axisCommandDone = (ax: Axis, id: number): boolean => id > 0 && (outcomeOf(ax, id) ?? (ax.doneCmd === id && ax.cmd === id))
export const axisCommandAborted = (ax: Axis, id: number): boolean => id > 0 && (outcomeOf(ax, id) === false || (ax.cmd === id && ax.state === 'errorStop' && ax.doneCmd !== id))
export const axisCommandQueued = (ax: Axis, id: number): boolean => ax.queue.some((q) => q.id === id)
export const axisQueued = (ax: Axis): [number, number] => (ax.queue.length ? [ax.queue[0]!.id, ax.queue.at(-1)!.id] : [0, -1])

// ---- commands ----

export function axisPower(ax: Axis, on: boolean): void {
  const w = wasm()
  writeAxis(w, ax)
  w.ma_power(on ? 1 : 0)
  readAxis(w, ax)
}

export function axisReset(ax: Axis): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_reset()
  readAxis(w, ax)
  return id
}

export function axisMoveAbsolute(ax: Axis, position: number, d: MoveDynamics, direction: ModuloDirection = 'shortest'): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_move_absolute(position, d.velocity, d.accel ?? 0, d.decel ?? 0, dynFlags(d), dirCode(direction))
  readAxis(w, ax)
  return id
}

export function axisMoveRelative(ax: Axis, distance: number, d: MoveDynamics): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_move_relative(distance, d.velocity, d.accel ?? 0, d.decel ?? 0, dynFlags(d))
  readAxis(w, ax)
  return id
}

export function axisMoveVelocity(ax: Axis, velocity: number, d: Omit<MoveDynamics, 'velocity'> = {}): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_move_velocity(velocity, d.accel ?? 0, d.decel ?? 0, dynFlags(d))
  readAxis(w, ax)
  return id
}

export function axisFollow(ax: Axis, setpoint: number): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_follow(setpoint)
  readAxis(w, ax)
  return id
}

export function axisHalt(ax: Axis, decel?: number): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_halt(decel ?? 0, decel !== undefined ? 1 : 0)
  readAxis(w, ax)
  return id
}

export function axisStop(ax: Axis, decel?: number): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_stop(decel ?? 0, decel !== undefined ? 1 : 0)
  readAxis(w, ax)
  return id
}

export function axisReleaseStop(ax: Axis): void {
  const w = wasm()
  writeAxis(w, ax)
  w.ma_release_stop()
  readAxis(w, ax)
}

export function axisHome(ax: Axis, position = 0): number {
  const w = wasm()
  writeAxis(w, ax)
  const id = w.ma_home(position)
  readAxis(w, ax)
  return id
}

export function stepAxis(ax: Axis, dt: number): void {
  if (!(dt > 0) || !ax.powered) return
  const w = wasm()
  writeAxis(w, ax)
  w.ma_step(dt)
  readAxis(w, ax)
}
