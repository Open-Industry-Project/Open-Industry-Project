import type { TagChange, TagValue } from '../core/live/tagChanges'
import { signalNames } from './signalNames'

// Drain dense bursts before a frame. A caller without a receiver must still
// poll the log often enough to keep up.
export type TagBatch = (changes: TagChange[]) => void
const BATCH_LIMIT = 16_384
const BATCH_TEXT_UNITS = 2 * 1024 * 1024
const TAG_LOG_LIMIT = 100_000

/** One history follows the run across changes in the contact model. */
export class TagLog {
  private pending?: TagChange[]
  private send?: TagBatch
  private units = 0
  private previous?: Record<string, TagValue>
  private time = 0
  lost = 0

  get active() { return !!this.pending }

  record(on: boolean, send?: TagBatch): void {
    this.pending = on ? [] : undefined
    this.send = on ? send : undefined
    this.units = 0
    this.previous = undefined
  }

  capture() {
    const saved = structuredClone({ pending: this.pending, units: this.units, previous: this.previous, time: this.time, lost: this.lost })
    return (log: TagLog) => { Object.assign(log, structuredClone(saved)) }
  }

  drain(): TagChange[] {
    if (!this.pending?.length) return []
    const changes = this.pending
    this.pending = []
    this.units = 0
    return changes
  }

  beginTick(t: number, inputs: Record<string, TagValue>): void {
    this.time = t
    if (!this.pending || this.previous === inputs) return
    for (const tag of signalNames(inputs) ?? Object.keys(inputs)) {
      const value = inputs[tag]!
      if (!Object.is(this.previous?.[tag], value)) this.append({ t, tag, value })
    }
    this.previous = inputs
  }

  part(part: string, tag: string, value: TagValue): void {
    if (this.pending) this.append({ t: this.time, tag, value, part })
  }

  private append(change: TagChange): void {
    if (!this.send) {
      if (this.pending!.length >= TAG_LOG_LIMIT) this.lost++
      else this.pending!.push(change)
      return
    }
    const units = change.tag.length + (change.part?.length ?? 0) + (typeof change.value === 'string' ? change.value.length : 0)
    if (this.pending!.length && this.units + units > BATCH_TEXT_UNITS) this.send(this.drain())
    this.units += units
    this.pending!.push(change)
    if (this.pending!.length >= BATCH_LIMIT || this.units >= BATCH_TEXT_UNITS) this.send(this.drain())
  }
}
