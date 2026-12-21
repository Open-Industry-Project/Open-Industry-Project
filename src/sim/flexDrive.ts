import { flexStations } from '../core/conveyor/flexPath'
import { motionTrig } from '../core/motionTrig'
import type { ParamValue } from '../core/parts/partApi'
import type { BehaviorInput, BehaviorOutput, PartTags } from './embeddedBehavior'
import type { DeviceRuntime } from './deviceRuntime'
import { PartClock, type PartTiming } from './partSleep'

const eyes = Array.from({ length: 16 }, (_, i) => 'e' + i)
const FPM = 0.00508

function eyeMask(beams: BehaviorInput['beams'], count: number) {
  let mask = 0
  for (let i = 0; i < count; i++) if (beams?.[eyes[i]!]?.hit) mask |= 1 << i
  return mask
}

/** Fit the static bed once. Derive headings with the SDK's deterministic
 * atan2 so bends, including a crossing of ±π, match scripted rigs exactly. */
function hingeAngles(points: number[][]) {
  const { stations } = flexStations(points, eyes.length)
  const joints: Record<string, number> = {}
  let previous = 0
  for (let i = 0; i < eyes.length; i++) {
    const a = stations[i]!, b = stations[i + 1]!
    const heading = motionTrig.atan2(-(b[1] - a[1]), b[0] - a[0])
    let angle = heading - previous
    while (angle > Math.PI) angle -= 2 * Math.PI
    while (angle < -Math.PI) angle += 2 * Math.PI
    if (Number.isFinite(angle)) joints['h' + i] = angle
    previous = heading
  }
  return Object.freeze(joints)
}

export class FlexDrive {
  private readonly speeds = new Array<number>(eyes.length).fill(0)
  readonly kind = 'flex'
  readonly joints: Record<string, number>
  private readonly fpm: boolean
  private readonly speed: number
  private readonly command: string
  private readonly run: string
  private readonly release: string
  readonly full: string
  private readonly gap: number
  private readonly accumulate: boolean
  constructor(p: Record<string, ParamValue>, key: (name: string) => string, private readonly clock: PartTiming) {
    this.joints = hingeAngles(p.points as number[][])
    const fpm = p.fpmUnits === true
    this.fpm = fpm
    this.speed = Number(fpm ? p.speedFpm : p.speed)
    this.command = key(String(fpm ? p.speedFpmTag : p.speedTag))
    this.run = key(String(p.runTag))
    this.release = key(String(p.releaseTag))
    this.full = key(String(p.fullTag))
    this.gap = Number(p.meterGap) || 0
    this.accumulate = !!p.accumulate
  }

  snapshot(state: Float64Array) {
    return { kind: this.kind, lastExit: state[0], lastEye: !!(state[1]! & 0x8000), seconds: this.clock.clock?.seconds,
      deadline: this.clock.clock?.deadline }
  }

  captureClock() {
    const clock = this.clock.clock
    return clock && { seconds: clock.seconds, deadline: clock.deadline }
  }

  restoreClock(seconds: number, deadline: number) {
    // The first resumed call advances this clock once before scheduling it.
    this.clock.clock = new PartClock(0, seconds, deadline)
  }

  changed(devices: DeviceRuntime, slot: number, beams: BehaviorInput['beams']): boolean {
    return !!devices.wasm.flex_changed(slot, eyeMask(beams, this.accumulate ? eyes.length : 1), this.accumulate)
  }

  step(devices: DeviceRuntime, slot: number, input: BehaviorInput, tags: PartTags, out: BehaviorOutput, dt: number): BehaviorOutput {
    const mask = eyeMask(input.beams, eyes.length)
    this.clock.begin(dt)
    tags.begin()
    let command = this.speed
    if (this.command) {
      tags.track(this.command)
      const raw = tags.read(this.command)
      command = typeof raw === 'number' ? raw : Number(raw === true)
    }
    const running = enabled(tags, this.run)
    const released = this.accumulate && enabled(tags, this.release)
    const now = this.accumulate && this.gap > 0 ? this.clock.read() : 0
    const moving = devices.wasm.flex(slot, mask, this.accumulate, command, this.fpm, running, released, now, this.gap)
    const speed = devices.physicalResult[0]!, deadline = devices.physicalResult[1]!
    if (Number.isFinite(deadline)) this.clock.wakeAt(deadline)
    if (out.values.speed !== speed) out.values = this.fpm ? { speed, speedFpm: Math.round(speed / FPM) } : { speed }
    const full = !!(mask & 1)
    if (this.full && out.tags[this.full] !== full) out.tags = { [this.full]: full }
    if (this.accumulate) {
      for (let i = 0; i < eyes.length; i++) this.speeds[i] = moving & (1 << i) ? speed : 0
      out.deckSpeed = this.speeds
    } else out.deckSpeed = speed
    return out
  }
}

function enabled(tags: PartTags, name: string): boolean {
  if (tags.driven[name] === undefined) return true
  tags.track(name)
  const v = tags.read(name)
  return typeof v === 'number' ? v !== 0 : v === true
}
