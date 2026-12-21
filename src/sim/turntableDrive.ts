import type { ParamValue } from '../core/parts/partApi'
import { motionTrig } from '../core/motionTrig'
import type { BehaviorInput, BehaviorOutput, PartTags } from './embeddedBehavior'
import type { DeviceRuntime } from './deviceRuntime'

const enum Turn { Seed = 1, Settled = 2, Grip = 4 }
const FPM = 0.00508
const empty = Object.freeze({})
const forward = [1, 0, 0] as const
const grips = [Object.freeze({ deck: false }), Object.freeze({ deck: true })]

function number(tags: PartTags, key: string): number {
  const v = tags.read(key)
  return typeof v === 'number' ? v : Number(v === true)
}

/** A grip arms one step before rotation and holds through the landing step.
 * The contact field also carries cargo that arrives during the turn. */
export class TurntableDrive {
  readonly kind = 'turntable'
  readonly initial: number
  private readonly top: number
  private readonly command: string
  private readonly lane: string
  private readonly fpm: boolean
  private readonly speed: number
  readonly enable: string
  readonly done: string

  constructor(p: Record<string, ParamValue>, key: (name: string) => string) {
    this.initial = Number(p.deckAngleDeg)
    this.top = Number(p.rotationSpeedDeg)
    this.command = key(String(p.angleTag))
    this.enable = key(String(p.enableTag))
    this.done = key(String(p.doneTag))
    const fpm = p.fpmUnits === true
    this.fpm = fpm
    this.speed = Number(fpm ? p.speedFpm : p.speed)
    this.lane = key(String(fpm ? p.speedFpmTag : p.speedTag))
  }

  snapshot(state: Float64Array) {
    return { kind: this.kind, angle: state[0], rate: state[1], phase: state[2], seeded: !!state[3] }
  }

  step(devices: DeviceRuntime, slot: number, input: BehaviorInput, tags: PartTags, out: BehaviorOutput, dt: number): BehaviorOutput {
    tags.begin()
    const enabled = tags.driven[this.enable] === undefined || number(tags, this.enable) !== 0
    const command = this.command ? number(tags, this.command) : this.initial
    const lane = this.lane ? number(tags, this.lane) : this.speed
    const flags = devices.wasm.turntable(slot, this.initial, command, enabled, this.top, lane, this.fpm, dt)
    const state = devices.physicalResult
    const radians = state[0]!, target = state[1]!, speed = state[2]!, rollerSpeed = state[3]!
    const settled = !!(flags & Turn.Settled)
    out.idle = false
    out.grips = grips[Number(!!(flags & Turn.Grip))]!
    if (!Object.is(out.joints.rotate, radians)) out.joints = { rotate: radians }
    const v = out.values
    if (!Object.is(v.speed, speed) || !Object.is(v.deckAngleDeg, target) || !Object.is(v.rollerSpeed, rollerSpeed)) {
      out.values = this.fpm ? { speed, speedFpm: Math.round(speed / FPM), deckAngleDeg: target, rollerSpeed }
        : { speed, deckAngleDeg: target, rollerSpeed }
    }
    const sv = out.surfaceVelocity!
    if (settled) {
      out.arc = undefined
      const c = motionTrig.cos(radians), s = motionTrig.sin(radians), f = input.forward ?? forward
      sv[0] = (f[0] * c + f[2] * s) * speed
      sv[2] = (f[2] * c - f[0] * s) * speed
    } else {
      sv[0] = sv[2] = 0
      out.arc = { cx: input.position?.[0] ?? 0, cz: input.position?.[2] ?? 0, omega: state[4]! }
    }
    if ((flags & Turn.Seed) && this.command) {
      out.tags = { [this.command]: this.initial }
      if (this.done) out.tags[this.done] = settled
    } else if (this.done) {
      if (out.tags[this.done] !== settled || (this.command && this.command in out.tags)) out.tags = { [this.done]: settled }
    } else out.tags = empty
    return out
  }
}
