import { partRuntime, reactionRuntime, SignalSubscriptions } from '../core/signalModule'
import type { PartClock } from './partSleep'
import type { SimulationPlan } from './simulationPlan'
import type { TravelArena } from './travelCount'
import type { PartSignals } from './partSignals'
import type { BehaviorInput } from './embeddedBehavior'
import type { NativeSensors } from './nativeSensors'
import type { BehaviorRecord, RigInstance } from './worldTypes'
import { WorldCommands } from './worldCommands'
import { CommandBatch } from './commandBatch'

type Tags = NonNullable<BehaviorInput['tags']>

export const COUNT_TRAVEL = -2147483648
const enum Begin { Keep, Reset, WakeSpeeds }
const enum Park { Inspect, Wait, WatchSpeeds }

/** The bits are in attach order. A wake changes membership, never execution order.
 * Only parts already proven to be waiting can leave the step loop. */
export class PartSchedule {
  constructor(private readonly signals?: PartSignals, private readonly counters?: TravelArena) {}

  private readonly runtime = partRuntime()
  readonly world = new WorldCommands(this.runtime)
  readonly commands = new CommandBatch(this.runtime)
  readonly reactions = reactionRuntime()
  private work = new Int32Array(0)
  private last = -1
  private cursor = 0
  private end = 0
  private driveBuffer = new Uint32Array(0)
  private drivePending = false
  private due = new Uint32Array(0)
  instruction = 0

  driveWords(count: number): Uint32Array {
    const runtime = this.runtime
    if (this.driveBuffer.length < count) {
      const capacity = Math.max(count, 32)
      const address = runtime.schedule_drive_buffer(capacity)
      this.driveBuffer = new Uint32Array(runtime.memory.buffer, address, capacity)
    }
    return this.driveBuffer
  }

  updateDrives(bind: boolean, words: number): void {
    const runtime = this.runtime
    this.end = 0
    this.drivePending = true
    runtime.schedule_drive_update(bind, words)
  }

  finishDrives(): void {
    if (!this.drivePending) return
    this.drivePending = false
    this.runtime.schedule_drive_finish()
  }

  bind(instructions: Int32Array): void {
    this.end = 0
    const runtime = this.runtime
    const p = runtime.schedule_bind(instructions.length)
    new Int32Array(runtime.memory.buffer, p, instructions.length).set(instructions)
  }

  /** Rust dispatches in attachment order. A cargo edit can invalidate the
   * unread suffix of a batch, including an encoder changing back to a script. */
  nextWork(start: number, plan?: SimulationPlan, dt = 0): number {
    const runtime = this.runtime
    if (!start || start !== this.last + 1 || this.cursor >= this.end) {
      this.cursor = 0
      this.end = runtime.schedule_batch(start)
      if (!this.end) return this.capacity
      if (!this.work.byteLength) this.work = new Int32Array(runtime.memory.buffer, runtime.schedule_work(), 512)
      plan?.prepare(this.work, this.end, dt)
    }
    // A clock or command allocation can detach the view mid-batch. The
    // fixed Rust work buffer still holds the unread instructions.
    if (!this.work.byteLength) {
      this.work = new Int32Array(runtime.memory.buffer, runtime.schedule_work(), 512)
    }
    this.last = this.work[this.cursor++]!
    this.instruction = this.work[this.cursor++]!
    return this.last
  }
  private readonly clocks: (BehaviorRecord | undefined)[] = []
  private clockCount = 0

  trackClock(b: BehaviorRecord, clock: PartClock): void {
    b.sleep!.clock = clock
    const slot = clock.bind(this.runtime)
    this.clocks[slot] = b
    this.clockCount++
  }

  /** Detaching a script releases both its input snapshot and any clock. */
  releaseClock(b: BehaviorRecord): void {
    b.sleep?.release()
    const clock = b.sleep?.clock
    if (!clock?.scheduled) return
    this.clocks[clock.release()] = undefined
    this.clockCount--
  }

  advanceClocks(dt: number): void {
    if (!this.clockCount) return
    const runtime = this.runtime
    const count = runtime.clock_advance(dt)
    if (!count) return
    const ptr = runtime.clock_due()
    if (this.due.length < count || this.due.byteOffset !== ptr)
      this.due = new Uint32Array(runtime.memory.buffer, ptr, count)
    for (let i = 0; i < count; i++) {
      const b = this.clocks[this.due[i]!]!
      b.sleep!.wake()
      this.wake(b)
    }
  }

  counterOnly(index: number): boolean {
    return !!this.runtime.schedule_counting(index)
  }

  private capacity = 0
  private readonly parked = new Map<BehaviorRecord, number>()
  private readonly subscriptions = new SignalSubscriptions()
  private byRow: (BehaviorRecord | undefined)[] = []
  private layout?: PartSignals['image']
  private previous?: Tags
  private beforeTick?: Tags
  beams?: NativeSensors
  private readonly wakeBeam = (b: BehaviorRecord) => this.wake(b)
  private driven?: Tags

  /** Reissue the command actually latched by the last completed step.
   * A paused write belongs to the next step. */
  lastInputs() {
    return { tags: { ...this.previous }, driven: Object.keys(this.driven ?? {}) }
  }
  private speeds: unknown
  private senseRev = -1

  reset(): void {
    if (!this.parked.size) return
    for (const [b, index] of this.parked) {
      b.sleep!.tags!.cur = this.previous!
      this.byRow[index] = undefined
      this.select(index, true)
    }
    this.parked.clear()
    this.subscriptions.clear()
    this.beams?.clear()
  }

  select(index: number, active: boolean, counterOnly = false): void {
    if (index > this.last) this.end = 0
    this.runtime.schedule_select(index, active, counterOnly)
  }

  rebuild(): void {
    this.reset()
    this.world.clear()
    this.end = 0
    this.runtime.schedule_reset()
  }

  begin(
    count: number, calm: boolean, tags: Tags, driven: Tags | undefined, speeds: unknown, senseRev: number,
    moved: readonly RigInstance[], pilot = false, plan?: SimulationPlan,
  ): void {
    if (this.capacity < count) {
      this.reset()
      this.capacity = Math.ceil(count / 32) * 32
      this.runtime.schedule_resize(count)
      this.byRow = new Array<BehaviorRecord | undefined>(this.capacity).fill(undefined)
    }
    const action = this.reactions.reaction_begin(calm, this.driven === driven, this.layout === this.signals?.image,
      senseRev, this.senseRev, speeds === this.speeds)
    if (action === Begin.Reset) this.reset()
    this.beams?.begin(pilot, this.wakeBeam)
    if (this.parked.size) {
      for (const rig of moved) this.wake(rig.rec)
      if (action === Begin.WakeSpeeds) this.wakeReaders(0)
    }
    if (this.signals) {
      plan?.bindKernel(this.signals.image)
      const drives = plan?.drives
      const devices = plan?.devices.schedule
      devices?.bind(this.signals.image, driven!)
      if (drives) drives.bind(this, this.signals.image, driven!)
      if (devices || drives || this.parked.size) for (const slot of this.signals.changed) {
        devices?.signalChanged(this, slot)
        drives?.signalChanged(slot)
        this.wakeReaders(slot + 1)
      }
    } else if (this.parked.size && tags !== this.previous) {
      // The reference mode checks the original names independently of slot binding.
      for (const b of this.parked.keys()) {
        for (const key of b.sleep!.tags!.watchedKeys()!) {
          if (!Object.is(tags[key], this.previous![key])) {
            this.wake(b)
            break
          }
        }
      }
    }
    this.layout = this.signals?.image
    this.beforeTick = this.previous
    this.previous = tags
    this.driven = driven
    this.speeds = speeds
    this.senseRev = senseRev
  }

  /** First scheduled index at or after start, or the end of the bitset. */
  next(start: number): number {
    return this.runtime.schedule_next(start)
  }

  private wakeReaders(slot: number): void {
    const rows = this.subscriptions.matching(slot)
    if (rows) for (const row of rows) this.wake(this.byRow[row]!)
  }

  /** Called only after stillWaiting checked the sensors, feedback and pose. */
  park(b: BehaviorRecord, index: number): void {
    const sleep = b.sleep!
    const keys = sleep.tags!.watchedKeys()
    const park = sleep.runtime.reaction_park(sleep.slot, !!b.mobile, !!b.gripsOn, !!keys)
    if (park === Park.Inspect) return
    if (b.sense?.emitters && !this.beams?.watch(b)) return
    this.parked.set(b, index)
    // Keep a running encoder in attachment order while its script sleeps.
    const counting = !!b.counter && this.counters!.running(b.counter)
    this.select(index, counting, counting)
    this.byRow[index] = b
    // Slot zero represents the conveyor speed snapshot.
    if (park === Park.WatchSpeeds) this.subscriptions.watch(0, index)
    if (this.layout) {
      // A missing slot can appear only on a layout change, which wakes every reader.
      for (const name of keys!) {
        const slot = this.layout.slot(name)
        if (slot >= 0) this.subscriptions.watch(slot + 1, index)
      }
    }
  }

  cargoEdited(at: number): void {
    // Earlier parts have already seen this tick's tags. Later ones still need the previous tick for edges.
    this.beams?.invalidate(b => this.wakeEdited(b, at))
  }

  wakeEdited(b: BehaviorRecord, at: number): void {
    this.wake(b, this.parked.get(b)! > at ? this.beforeTick : this.previous)
  }

  wake(b: BehaviorRecord, previous = this.previous): void {
    const index = this.parked.get(b)
    if (index === undefined) return
    this.select(index, true)
    this.parked.delete(b)
    if (b.sense?.emitters) this.beams?.forget(b)
    const tags = b.sleep!.tags!
    // A newly selected branch can read an edge on a tag it was not watching.
    tags.cur = previous!
    this.subscriptions.forget(index)
    this.byRow[index] = undefined
  }
}
