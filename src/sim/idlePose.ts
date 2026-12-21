// Static idle actuation preview: the stopped-sim twin of the running frame's per-tick joint output.
//
// OIP Script parts settle and run live stopped-Use sessions through oipIdleRuntime (pure Rust-backed
// components and controllers, without embeddedBehavior). Legacy behavior.js parts route through
// legacyJsCompat so the JS behavior runtime stays out of the editor's eager bundle.

import { isOipScript } from '../core/parts/oipSource'
import { compilePartScript } from '../core/parts/partScript'
import type { ParamValue } from '../core/parts/partApi'
import { jointRestValue } from '../core/parts/partGeometry'
import type { InstancePose, SubPose } from '../core/rig/rigPose'
import { getLegacyJsCompat, type IdleBehaviorInstance } from './legacyJsCompat'
import { createOipIdleInstance } from './oipIdleRuntime'

/** A settled device pose to apply to a rig at rest: `joints` in the sim's units (rad / m), `subPoses` the
 *  free-form link overrides, `lamps` the emissive states (a maintained button's lit cap) - the joint/subPose/
 *  lamp halves of a sim frame, minus everything physics-driven. */
export interface IdlePose {
  joints: Record<string, number>
  subPoses: Record<string, SubPose>
  /** emissive lamp states at this pose; absent = leave the lamps at rest */
  lamps?: Record<string, boolean>
}

// A cached script can pose its joints and lamps before the compiler is loaded.
function canPose(source: string): boolean {
  return !isOipScript(source) || !!compilePartScript(source).hasIdlePose
}

function createIdleInstance(
  source: string,
  params: Record<string, ParamValue>,
  jointsJson?: string,
  arraysJson?: string,
): IdleBehaviorInstance | null {
  const paramsJson = JSON.stringify(params ?? {})
  if (isOipScript(source)) return createOipIdleInstance(source, paramsJson, jointsJson, arraysJson)
  return getLegacyJsCompat()?.createIdleInstance(source, paramsJson, jointsJson, arraysJson) ?? null
}

const DT = 1 / 60
const MAX_STEPS = 300
const SETTLE_EPS = 1e-4
const STILL_TICKS = 30
const PULSE_GAP_MAX = 120

// A declarative component reports unfinished motion, feedback and timers via
// its wake flag. With steady inputs a second identical idle pose is final.
function settled(inst: IdleBehaviorInstance, still: number, idle?: boolean): boolean {
  return still >= STILL_TICKS || (still > 0 && !!idle && inst.componentProgram)
}

function pulseReplay(pulses: number): { press(i: number, still: number): boolean; readonly done: boolean; readonly budget: number } {
  let left = pulses
  let since = 0
  return {
    press(i, still) {
      since++
      if (left === 0 || !(i === 0 || still >= STILL_TICKS || since >= PULSE_GAP_MAX)) return false
      left--
      since = 0
      return true
    },
    get done() {
      return left === 0
    },
    budget: MAX_STEPS + pulses * PULSE_GAP_MAX,
  }
}

function maxJointDelta(a: Record<string, number>, b: Record<string, number>): number {
  let m = 0
  for (const k of Object.keys(b)) {
    const d = Math.abs((b[k] ?? 0) - (a[k] ?? 0))
    if (d > m) m = d
  }
  return m
}

function maxPoseDelta(a: InstancePose | null | undefined, b: InstancePose | null | undefined): number {
  let m = 0
  for (const ch of ['position', 'rotation', 'quat'] as const) {
    const va = a?.[ch]
    const vb = b?.[ch]
    if (!va && !vb) continue
    for (let i = 0; i < (va ?? vb)!.length; i++) {
      const d = Math.abs((vb?.[i] ?? 0) - (va?.[i] ?? 0))
      if (d > m) m = d
    }
  }
  return m
}

function maxSubPoseDelta(a: IdlePose['subPoses'], b: IdlePose['subPoses']): number {
  let m = 0
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    m = Math.max(m, maxPoseDelta(a[k], b[k]))
    const ia = a[k]?.instances ?? []
    const ib = b[k]?.instances ?? []
    for (let i = 0; i < Math.max(ia.length, ib.length); i++) m = Math.max(m, maxPoseDelta(ia[i], ib[i]))
  }
  return m
}

function instancePosesOnly(subPoses: IdlePose['subPoses']): IdlePose['subPoses'] {
  const out: IdlePose['subPoses'] = {}
  for (const [k, v] of Object.entries(subPoses)) if (v.instances) out[k] = { instances: v.instances }
  return out
}

function settleTo(inst: IdleBehaviorInstance, prePulses: number, zones?: Record<string, number>): IdlePose | null {
  let last: Record<string, number> = {}
  let lastSub: IdlePose['subPoses'] = {}
  let lastLamps: Record<string, boolean> = {}
  let still = 0
  const replay = pulseReplay(prePulses)
  for (let i = 0; i < replay.budget; i++) {
    const used = replay.press(i, still)
    const out = inst.step({ used, ...(zones ? { zones } : {}) }, DT)
    if (!out) return null
    const moving = maxJointDelta(last, out.joints) >= SETTLE_EPS || maxSubPoseDelta(lastSub, out.subPoses) >= SETTLE_EPS
    last = out.joints
    lastSub = out.subPoses
    lastLamps = out.lamps
    still = moving || used ? 0 : still + 1
    if (replay.done && i > 0 && settled(inst, still, out.idle)) break
  }
  return { joints: { ...last }, subPoses: lastSub, ...(Object.keys(lastLamps).length > 0 ? { lamps: { ...lastLamps } } : {}) }
}

/** Settle a part's behavior to the static pose it holds for `params` under neutral input. */
export function settleIdlePose(source: string, params: Record<string, ParamValue>, usePulses = 0, zones?: Record<string, number>, jointsJson?: string, arraysJson?: string): IdlePose | null {
  if (!canPose(source)) return null
  const inst = createIdleInstance(source, params, jointsJson, arraysJson)
  if (!inst) return null
  try {
    let prev: Record<string, number> = {}
    let last: Record<string, number> = {}
    let prevSub: IdlePose['subPoses'] = {}
    let lastSub: IdlePose['subPoses'] = {}
    let lastLamps: Record<string, boolean> = {}
    let converged = false
    let still = 0
    const replay = pulseReplay(usePulses)
    for (let i = 0; i < replay.budget; i++) {
      const used = replay.press(i, still)
      const out = inst.step({ used, ...(zones ? { zones } : {}) }, DT)
      if (!out) break
      prev = last
      last = out.joints
      prevSub = lastSub
      lastSub = out.subPoses
      lastLamps = out.lamps
      still = used || maxJointDelta(prev, last) >= SETTLE_EPS || maxSubPoseDelta(prevSub, lastSub) >= SETTLE_EPS ? 0 : still + 1
      if (replay.done && i > 0 && settled(inst, still, out.idle)) {
        converged = true
        break
      }
    }
    const joints: Record<string, number> = {}
    for (const name of Object.keys(last)) {
      if (Math.abs((last[name] ?? 0) - (prev[name] ?? 0)) < SETTLE_EPS) joints[name] = last[name]!
    }
    const subPoses = converged ? lastSub : instancePosesOnly(lastSub)
    const lamps = converged ? lastLamps : {}
    const hasJoints = Object.keys(joints).length > 0
    const hasSubPoses = Object.keys(subPoses).length > 0
    const hasLamps = Object.keys(lamps).length > 0
    return hasJoints || hasSubPoses || hasLamps ? { joints, subPoses, ...(hasLamps ? { lamps } : {}) } : null
  } finally {
    inst.dispose()
  }
}

/** Fill in joints a settle could not pin from their declared `rest` param bindings. */
export function withJointRests(
  pose: IdlePose | null,
  joints: readonly { name: string; rest?: { param: string; scale?: number; add?: number } }[],
  params: Record<string, ParamValue>,
): IdlePose | null {
  const rests: Record<string, number> = {}
  for (const j of joints) {
    if (pose && j.name in pose.joints) continue
    const v = jointRestValue(j, params)
    if (v !== undefined) rests[j.name] = v
  }
  if (Object.keys(rests).length === 0) return pose
  return pose ? { ...pose, joints: { ...rests, ...pose.joints } } : { joints: rests, subPoses: {} }
}

const REST_TICKS = 90

export function idleKey(behavior: string, params: Record<string, ParamValue>, zones?: Record<string, number>): string {
  return `${behavior} ${JSON.stringify(params)} ${zones ? JSON.stringify(zones) : ''}`
}

/** A stopped-scene Use, live: opens a throwaway instance at its authored pose and steps it per frame. */
export class IdleUseSession {
  pose: IdlePose
  private readonly rest: IdlePose
  private acc = 0
  private still = REST_TICKS
  private readonly queued: (string | null)[] = []
  private dead = false

  private constructor(
    private readonly inst: IdleBehaviorInstance,
    start: IdlePose,
    private readonly zones: Record<string, number> | undefined,
  ) {
    this.pose = start
    this.rest = start
  }

  static open(source: string, params: Record<string, ParamValue>, zones?: Record<string, number>, jointsJson?: string, arraysJson?: string): IdleUseSession | null {
    if (!canPose(source)) return null
    const inst = createIdleInstance(source, params, jointsJson, arraysJson)
    if (!inst) return null
    const start = settleTo(inst, 0, zones)
    if (!start) {
      inst.dispose()
      return null
    }
    return new IdleUseSession(inst, start, zones)
  }

  press(link?: string): void {
    if (this.dead) return
    this.queued.push(link ?? null)
    this.still = 0
  }

  advance(dt: number): boolean {
    if (this.dead) return false
    this.acc += Math.min(dt, 0.1)
    let changed = false
    while (this.acc >= DT) {
      this.acc -= DT
      const used = this.queued.length > 0
      const link = used ? this.queued.shift() : null
      const out = this.inst.step({ used, ...(link ? { usedLinks: [link] } : {}), ...(this.zones ? { zones: this.zones } : {}) }, DT)
      if (!out) {
        this.dead = true
        return changed
      }
      const moving = maxJointDelta(this.pose.joints, out.joints) >= SETTLE_EPS || maxSubPoseDelta(this.pose.subPoses, out.subPoses) >= SETTLE_EPS
      const lamps = Object.keys(out.lamps).length > 0 ? { ...out.lamps } : undefined
      const relit = JSON.stringify(lamps ?? {}) !== JSON.stringify(this.pose.lamps ?? {})
      if (moving || relit) changed = true
      this.pose = { joints: { ...out.joints }, subPoses: out.subPoses, ...(lamps ? { lamps } : {}) }
      this.still = moving || relit || used ? 0 : this.still + 1
    }
    return changed
  }

  get settled(): boolean {
    return this.dead || (this.queued.length === 0 && this.still >= STILL_TICKS)
  }

  get atRest(): boolean {
    if (this.dead || this.queued.length > 0 || this.still < REST_TICKS) return false
    const a = this.pose
    const b = this.rest
    return (
      maxJointDelta(a.joints, b.joints) < SETTLE_EPS &&
      maxJointDelta(b.joints, a.joints) < SETTLE_EPS &&
      maxSubPoseDelta(a.subPoses, b.subPoses) < SETTLE_EPS &&
      JSON.stringify(a.lamps ?? {}) === JSON.stringify(b.lamps ?? {})
    )
  }

  dispose(): void {
    this.inst.dispose()
    this.dead = true
  }
}
