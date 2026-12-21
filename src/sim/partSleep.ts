// The SDK owns tag bindings, object identities and sensor queries. Rust keeps
// each reactive script's sampled inputs and decides whether to call it again.
import type { SpeedRamp } from './speedRamp'
import { clockRuntime, type PartRuntime, type ReactionRuntime } from '../core/signalModule'
import type { FrameBeamHit } from '../core/frame'
import type { SensorRegistry } from './sensorRegistry'
import type { BehaviorInput, BehaviorOutput, PartTags } from './embeddedBehavior'
import type { BehaviorRecord } from './worldTypes'

type ScheduledClocks = Pick<PartRuntime, 'clock_time' | 'clock_deadline' | 'clock_create' | 'clock_remove'>

let unbound: ReturnType<typeof clockRuntime> | undefined

/** A clock can run in a standalone script before its first scheduled sleep. */
export class PartClock {
  private runtime?: ScheduledClocks
  private slot = -1
  constructor(readonly period: number, private elapsed = 0, private limit = Infinity) {}

  get scheduled() { return !!this.runtime }
  get seconds() { return this.runtime ? this.runtime.clock_time(this.slot) : this.elapsed }
  get deadline() { return this.limit }
  set deadline(t: number) {
    if (t === this.limit) return
    this.limit = t
    this.runtime?.clock_deadline(this.slot, t)
  }

  advance(dt: number): void {
    this.elapsed = (unbound ??= clockRuntime()).clock_unbound(this.elapsed, dt, this.period)
  }

  bind(runtime: ScheduledClocks) {
    this.runtime = runtime
    return this.slot = runtime.clock_create(this.elapsed, this.period, this.limit)
  }

  release() {
    this.elapsed = this.seconds
    this.runtime!.clock_remove(this.slot)
    this.runtime = undefined
    return this.slot
  }
}

/** Requests made by one script instance. A new call replaces all deadlines. */
export class PartTiming {
  requested = false
  ramp?: SpeedRamp
  clock?: PartClock
  private dt = 0

  begin(dt: number): void {
    this.requested = false
    this.dt = dt
    this.ramp?.begin()
    if (this.clock) {
      if (!this.clock.scheduled) this.clock.advance(dt)
      this.clock.deadline = Infinity
    }
  }

  read(period = 0): number {
    if (!Number.isFinite(period) || period < 0) throw Error('Clock period must be finite and nonnegative')
    if (!this.clock) {
      this.clock = new PartClock(period)
      this.clock.advance(this.dt)
    } else if (this.clock.period !== period) throw Error('A part clock has one fixed period')
    return this.clock.seconds
  }

  wakeAt(seconds: number): void {
    const clock = this.clock
    if (!clock) throw Error('Read clock() before scheduling a wake')
    if (!Number.isFinite(seconds) || seconds < 0 || (clock.period && seconds > clock.period))
      throw Error('Wake time is outside the clock range')
    clock.deadline = Math.min(clock.deadline, seconds)
  }
}

const enum Fields { Idle = 1, Ages = 2, Beams = 4 }
const enum Sense { Inspect, Wait, Cast, CheckBlocked, CheckNear }
const enum Reading { Zone, Age, Joint, Grip, Width, Count }

type Tags = NonNullable<BehaviorInput['tags']>

export class SleepState {
  clock?: PartClock
  private row = -1
  private names?: Map<string, number>
  private driven: unknown
  private speeds: unknown
  private position: unknown
  private forward: unknown
  beams?: Record<string, FrameBeamHit>

  constructor(readonly tags: PartTags | undefined, readonly runtime: ReactionRuntime) {}

  get slot(): number {
    if (this.row < 0) this.row = this.runtime.reaction_create()
    return this.row
  }

  release(): void {
    if (this.row >= 0) this.runtime.reaction_release(this.row)
    this.row = -1
    this.names = undefined
  }

  wake(): void {
    if (this.row >= 0) this.runtime.reaction_wake(this.row)
  }

  /** Keys are local to this script. Sending the name index keeps comparisons
   * independent of enumeration order, including feedback rewritten in place. */
  private key(name: string): number {
    const names = this.names ??= new Map()
    let id = names.get(name)
    if (id === undefined) names.set(name, id = names.size)
    return id
  }

  private values(record: boolean, field: Reading, table: Record<string, number | boolean> | undefined): void {
    if (!table) return
    for (const name in table) {
      this.runtime.reaction_value(this.row, record, this.key(name) * Reading.Count + field, +table[name]!)
    }
  }

  private rays(record: boolean, beams: BehaviorInput['beams']): void {
    if (!beams) return
    for (const name in beams) {
      const b = beams[name]!
      this.runtime.reaction_beam(this.row, record, this.key(name), b.hit, b.distance,
        b.color[0], b.color[1], b.color[2], record || b.marks === this.beams?.[name]?.marks)
    }
  }

  /** A compiled device can consume a new beam record without running its script. */
  refreshBeams(beams: BehaviorInput['beams']): void {
    this.runtime.reaction_clear_beams(this.slot)
    this.rays(true, beams)
    this.beams = beams
  }

  private sample(record: boolean, fields: number, inp: BehaviorInput): void {
    if (fields & Fields.Beams) this.rays(record, inp.beams)
    this.values(record, Reading.Zone, inp.zones)
    if (fields & Fields.Ages) this.values(record, Reading.Age, inp.zoneAges)
    this.values(record, Reading.Joint, inp.joints)
    this.values(record, Reading.Grip, inp.grips)
    this.values(record, Reading.Width, inp.gripWidths)
  }

  note(inp: BehaviorInput, idle: boolean, speeds: boolean, details: boolean): boolean {
    // A script that always steps never needs a snapshot slot.
    if (!idle && this.row < 0) return false
    const fields = this.runtime.reaction_note(this.slot, idle, speeds, details,
      inp.zoneMarks !== undefined || inp.zoneMix !== undefined)
    if (!(fields & Fields.Idle)) return false
    this.driven = inp.driven
    this.speeds = inp.conveyorSpeeds
    this.position = inp.position
    this.forward = inp.forward
    this.beams = inp.beams
    this.sample(true, fields, inp)
    return true
  }

  stable(tags: Tags | undefined, driven: unknown, speeds: unknown, position: unknown, forward: unknown): boolean {
    return this.row >= 0 && !!this.runtime.reaction_stable(this.row, !!tags && !!this.tags?.same(tags),
      this.driven === driven, this.speeds === speeds, this.position === position && this.forward === forward)
  }

  waits(inp: BehaviorInput, wake: boolean): boolean {
    if (this.row < 0) return false
    const stable = this.stable(inp.tags, inp.driven, inp.conveyorSpeeds, inp.position, inp.forward)
    const fields = this.runtime.reaction_check(this.row, stable, wake, inp.used === true, inp.weights !== undefined,
      inp.zoneMarks !== undefined || inp.zoneMix !== undefined, inp.beams === this.beams,
      (inp.beams === undefined) !== (this.beams === undefined))
    if (!(fields & Fields.Idle)) return false
    this.sample(false, fields, inp)
    return !!this.runtime.reaction_finish(this.row)
  }
}

/** Audit skipped parts against the full input comparison. */
export const waitCheck = { on: false }

/** A fast probe can ask for just a beam cast before the host assembles a full input. */
export function stillWaiting(
  b: BehaviorRecord,
  tags: NonNullable<BehaviorInput['tags']>,
  driven: unknown,
  speeds: unknown,
  senseRev: number,
  sensors: Pick<SensorRegistry, 'beamsOf' | 'zonesOf' | 'nothingNear' | 'native'>,
  loadCells: { has(partId: string): boolean },
  arrivals = false,
): boolean | 'cast' {
  const s = b.sleep
  if (!s?.stable(tags, driven, speeds, b.pos, b.fwd)) return false
  let sense = b.sense
  if (sense === undefined || sense.rev !== senseRev) {
    const id = b.partId
    sense = b.sense = { rev: senseRev, emitters: id ? sensors.beamsOf(id) : undefined, plain: !id || (sensors.zonesOf(id) === undefined && !loadCells.has(id)) }
  }
  const em = sense.emitters
  const cached = b.beamHits && s.beams === b.beamHits ? b.beamList?.length : undefined
  const action = s.runtime.reaction_sense(b.feedbackRev ?? 0, b.calmRev ?? NaN, sense.plain, em?.length ?? -1,
    cached ?? -1, s.beams !== undefined, arrivals, !!b.beamsClear)
  switch (action) {
    case Sense.Wait: return true
    case Sense.Cast: return 'cast'
    case Sense.CheckBlocked: return sensors.native?.blockedAgain(b) ? true : 'cast'
    case Sense.CheckNear:
      if (!sensors.nothingNear(em!, b)) return 'cast'
      b.beamBoxes = undefined
      return true
    default: return false
  }
}

export function noteCall(s: SleepState, inp: BehaviorInput, out: BehaviorOutput): boolean {
  return s.note(inp, out.idle === true, out.readSpeeds === true, out.readZoneDetails === true)
}
