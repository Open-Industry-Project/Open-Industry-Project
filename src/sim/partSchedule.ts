import type { BehaviorInput } from './embeddedBehavior'
import { BeamSchedule } from './beamSchedule'
import type { CargoRegistry } from './cargoRegistry'
import type { BehaviorRecord, RigInstance } from './worldTypes'

type Tags = NonNullable<BehaviorInput['tags']>

/** The bits are in attach order. A wake changes membership, never execution order.
 * Only parts already proven to be waiting can leave the step loop. */
export class PartSchedule {
  private active = new Uint32Array(0)
  private readonly parked = new Map<BehaviorRecord, number>()
  private readonly readers = new Map<string, Set<BehaviorRecord>>()
  private readonly speedReaders = new Set<BehaviorRecord>()
  private previous?: Tags
  private beforeTick?: Tags
  private readonly beams = new BeamSchedule()
  private readonly wakeBeam = (b: BehaviorRecord) => this.wake(b)
  private driven: unknown
  private speeds: unknown
  private senseRev = -1

  reset(): void {
    if (!this.parked.size) return
    for (const b of this.parked.keys()) b.sleep!.tags!.cur = this.previous!
    this.parked.clear()
    this.readers.clear()
    this.speedReaders.clear()
    this.beams.clear()
    this.active.fill(0xffffffff)
  }

  begin(
    count: number, calm: boolean, tags: Tags, driven: unknown, speeds: unknown, senseRev: number,
    moved: readonly RigInstance[], cargo?: CargoRegistry, pilot = false, beamParts = 0,
  ): void {
    const words = Math.ceil(count / 32)
    if (this.active.length < words) this.active = new Uint32Array(words).fill(0xffffffff)
    if (!calm || this.driven !== driven || this.senseRev !== senseRev) this.reset()
    if (cargo) this.beams.begin(cargo, pilot, beamParts, this.wakeBeam)
    if (this.parked.size) {
      for (const rig of moved) this.wake(rig.rec)
      if (speeds !== this.speeds) for (const b of this.speedReaders) this.wake(b)
      if (tags !== this.previous) {
        for (const [key, parts] of this.readers) {
          if (tags[key] !== this.previous![key]) for (const b of parts) this.wake(b)
        }
      }
    }
    this.beforeTick = this.previous
    this.previous = tags
    this.driven = driven
    this.speeds = speeds
    this.senseRev = senseRev
  }

  /** First scheduled index at or after start, or the end of the bitset. */
  next(start: number): number {
    let word = start >>> 5
    let bits = this.active[word]! & (-1 << (start & 31))
    while (!bits && ++word < this.active.length) bits = this.active[word]!
    return bits ? word * 32 + 31 - Math.clz32(bits & -bits) : this.active.length * 32
  }

  /** Called only after stillWaiting checked the sensors, feedback and pose. */
  park(b: BehaviorRecord, index: number, reach = 0): void {
    if (b.mobile || b.gripsOn || (b.travel?.on && b.travel.speed !== 0)) return
    const sleep = b.sleep!
    const keys = sleep.tags!.watchedKeys()
    if (!keys) return
    if (b.sense?.emitters && !this.beams.watch(b, reach)) return
    this.parked.set(b, index)
    this.active[index >>> 5]! &= ~(1 << (index & 31))
    if (sleep.usesSpeeds) this.speedReaders.add(b)
    for (const key of keys) {
      let parts = this.readers.get(key)
      if (!parts) this.readers.set(key, parts = new Set())
      parts.add(b)
    }
  }

  cargoEdited(at: number): void {
    // Earlier parts have already seen this tick's tags. Later ones still need the previous tick for edges.
    this.beams.invalidate(b => this.wake(b, this.parked.get(b)! > at ? this.beforeTick : this.previous))
  }

  private wake(b: BehaviorRecord, previous = this.previous): void {
    const index = this.parked.get(b)
    if (index === undefined) return
    this.active[index >>> 5]! |= 1 << (index & 31)
    this.parked.delete(b)
    if (b.sense?.emitters) this.beams.forget(b)
    this.speedReaders.delete(b)
    const tags = b.sleep!.tags!
    // A newly selected branch can read an edge on a tag it was not watching.
    tags.cur = previous!
    for (const key of tags.watchedKeys()!) {
      const parts = this.readers.get(key)
      if (parts?.delete(b) && !parts.size) this.readers.delete(key)
    }
  }
}
