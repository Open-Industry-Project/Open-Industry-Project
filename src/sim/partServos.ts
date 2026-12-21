import type { ParamValue, Servo } from '../core/parts/partApi'
import type { RigJoint } from '../core/parts/partPackage'
import { jointLimits, type RigParams } from '../core/rig/rigPose'
import { MotionRows } from '../core/motionRows'
import {
  axisCommandAborted, axisCommandDone, axisCommandQueued, axisFollow, axisHalt, axisHome, axisInPosition, axisMoveAbsolute, axisMoveRelative, axisMoveVelocity,
  axisPosition, axisPower, axisReleaseStop, axisReset, axisStop, createAxis, type Axis, type ModuloDirection,
} from '../core/motionAxis'

export function buildServos(joints: readonly RigJoint[], params: Record<string, ParamValue>, indexed: boolean): Map<string, Axis> {
  const count = indexed ? joints.filter(j => j?.servo).length : 0
  const rows = count ? new MotionRows(count) : undefined
  const servos = new Map<string, Axis>()
  for (const j of joints) {
    const sv = j?.servo
    if (!sv || typeof j.name !== 'string' || !Number.isFinite(j.min) || !Number.isFinite(j.max)) continue
    const [lo, hi] = jointLimits(j, params as RigParams)
    let rest = 0
    if (j.rest) {
      const p = params[j.rest.param]
      if (typeof p === 'number') rest = p * (j.rest.scale ?? 1) + (j.rest.add ?? 0)
    }
    const at = sv.modulo ? rest : Math.min(Math.max(rest, lo), hi)
    const initial = createAxis({ min: lo, max: hi, maxVelocity: sv.maxVelocity, maxAccel: sv.maxAccel, maxDecel: sv.maxDecel, modulo: sv.modulo }, at)
    servos.set(j.name, rows ? rows.add(initial) : initial)
  }
  return servos
}

const DIRECTIONS: readonly ModuloDirection[] = ['shortest', 'positive', 'negative', 'current']

/** The handle part code drives one servo through. Every argument is read once into a local and checked there
 *  (a getter or Proxy must not pass the check and then hand the kernel something else: docs/part-sandbox.md);
 *  a non-number reaches the kernel as NaN, which it refuses. */
export function servoHandle(ax: Axis): Servo {
  const num = (v: unknown): number => (typeof v === 'number' ? v : Number.NaN)
  const optNum = (v: unknown): number | undefined => (v === undefined ? undefined : num(v))
  const move = (m: unknown) => {
    const o = (typeof m === 'object' && m !== null ? m : {}) as Record<string, unknown>
    const velocity = num(o.velocity)
    const accel = optNum(o.accel)
    const decel = optNum(o.decel)
    const buffered = o.buffered === true
    const d = o.direction
    return { dyn: { velocity, accel, decel, buffered }, direction: (DIRECTIONS as readonly unknown[]).includes(d) ? (d as ModuloDirection) : 'shortest' }
  }
  return Object.freeze({
    get position() { return axisPosition(ax) },
    get velocity() { return ax.v },
    get state() { return ax.state },
    get powered() { return ax.powered },
    get homed() { return ax.homed },
    get error() { return ax.error },
    get inPosition() { return axisInPosition(ax) },
    power: (on: boolean) => axisPower(ax, on === true),
    moveAbsolute: (position: number, m: unknown) => {
      const p = num(position)
      const { dyn, direction } = move(m)
      return axisMoveAbsolute(ax, p, dyn, direction)
    },
    moveRelative: (distance: number, m: unknown) => {
      const d = num(distance)
      return axisMoveRelative(ax, d, move(m).dyn)
    },
    moveVelocity: (velocity: number, m?: unknown) => {
      const v = num(velocity)
      const { dyn } = move(m)
      return axisMoveVelocity(ax, v, { accel: dyn.accel, decel: dyn.decel, buffered: dyn.buffered })
    },
    follow: (setpoint: number) => axisFollow(ax, num(setpoint)),
    halt: (decel?: number) => axisHalt(ax, optNum(decel)),
    stop: (decel?: number) => axisStop(ax, optNum(decel)),
    releaseStop: () => axisReleaseStop(ax),
    reset: () => axisReset(ax),
    home: (position?: number) => axisHome(ax, position === undefined ? 0 : num(position)),
    done: (id: number) => axisCommandDone(ax, num(id)),
    aborted: (id: number) => axisCommandAborted(ax, num(id)),
    queued: (id: number) => axisCommandQueued(ax, num(id)),
  }) as Servo
}
