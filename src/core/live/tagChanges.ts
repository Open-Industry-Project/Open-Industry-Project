// Every change of a tag at the boundary between the parts and the controllers, at the step it happened: what the
// parts were handed (the program's outputs and the links' values) and what each part wrote (its sensors and
// feedback). The recording's frames are sampled about 20 times a second and can miss a pulse one scan long. This
// history keeps them. The Rust session and the callback host collect changes at each step.
//
// It is small. The demo cell changes about nine tags a simulated second across 73 tags, so ten minutes is a few
// thousand entries. Selected PLC variables use separate histories with the same Rust storage.

import { recordingInstance } from '../replayModule'

export type TagValue = number | boolean | string

/** One change. `part` is the part that wrote the tag; absent, a controller or a link wrote it for the parts to read. */
export interface TagChange {
  /** sim time (s) of the step the parts saw the value or wrote it */
  t: number
  tag: string
  value: TagValue
  part?: string
  /** Release number in a selected PLC history. */
  scan?: number
}

/** A history keeps at most this many changes, dropping the oldest. Far above what a line produces in ten minutes. */
export const MAX_TAG_CHANGES = 500_000

// Names stay addressable through the baseline. A string value lasts only
// until the last retained write containing it is replaced.
class Names {
  readonly ids = new Map<string, number>()
  readonly names: string[] = ['']

  id(name: string): number {
    let id = this.ids.get(name)
    if (id === undefined) {
      id = this.names.push(name) - 1
      this.ids.set(name, id)
    }
    return id
  }
}

interface Tags {
  tags_accept(recording: boolean, limit: number, unitLimit: number): number
  tags_units(): number
  tags_trim(time: number): number
  tags_forget(time: number): number
  tags_resume(time: number): void
  tags_exact_from(): number
  tags_count(): number
  tags_value(tag: number, time: number, part: number): number
  tags_snapshot(time: number, part: number): number
  tags_range(tag: number, part: number, from: number, to: number): number
  memory: { buffer: ArrayBuffer }
  tags_prepare(count: number): number
  tags_released(): number
  tags_data(): number
}

// Each row holds two doubles (time, value) and four words (tag, writer, scan, text units).
// The low bits of the writer identify a number, boolean or string handle.
const NUMBER = 0, BOOL = 1, STRING = 2

export class TagChangeHistory {
  constructor(private readonly limit = MAX_TAG_CHANGES, private readonly unitLimit = 0) {}

  get units(): number { return this.storage?.tags_units() ?? 0 }
  private storage?: Tags
  private tags = new Names()
  private parts = new Names()
  private readonly strings = new Map<number, string>()
  private nextString = 0
  private recording = true

  private get wasm(): Tags {
    return this.storage ??= recordingInstance() as Tags
  }

  get exactFrom(): number {
    return this.storage?.tags_exact_from() ?? 0
  }

  get count(): number {
    return this.storage?.tags_count() ?? 0
  }

  clear(): void {
    this.storage = undefined
    this.tags = new Names()
    this.parts = new Names()
    this.strings.clear()
    this.nextString = 0
  }

  /** While off, retain only the latest value per writer. */
  record(on: boolean, now: number): void {
    if (on === this.recording) return
    this.recording = on
    if (on) this.wasm.tags_resume(now)
  }

  accept(changes: readonly TagChange[]): void {
    if (!changes.length) return
    const wasm = this.wasm
    const ptr = wasm.tags_prepare(changes.length)
    const data = new Float64Array(wasm.memory.buffer, ptr, changes.length * 4)
    const ids = new Uint32Array(data.buffer, data.byteOffset, changes.length * 8)
    for (let i = 0; i < changes.length; i++) {
      const { t, value, tag, part, scan } = changes[i]!
      const writer = part === undefined ? 0 : this.parts.id(part)
      const kind = typeof value === 'string' ? STRING : typeof value === 'boolean' ? BOOL : NUMBER
      data[i * 4] = t
      if (typeof value === 'string') {
        this.strings.set(++this.nextString, value)
        data[i * 4 + 1] = this.nextString
      } else data[i * 4 + 1] = Number(value)
      ids[i * 8 + 4] = this.tags.id(tag)
      ids[i * 8 + 5] = writer << 2 | kind
      ids[i * 8 + 6] = scan ?? 0
      ids[i * 8 + 7] = this.unitLimit ? tag.length + (typeof value === 'string' ? value.length : 0) : 0
    }
    this.release(wasm.tags_accept(this.recording, this.limit, this.unitLimit))
  }

  trimBefore(t: number): void {
    this.release(this.wasm.tags_trim(t))
  }

  /** Drop the changes at or after `t`: the run went back and records them again. */
  forget(t: number): void {
    if (this.storage) this.release(this.storage.tags_forget(t))
  }

  private release(count: number): void {
    if (!count) return
    const wasm = this.wasm
    const released = new Float64Array(wasm.memory.buffer, wasm.tags_released(), count)
    for (const id of released) this.strings.delete(id)
  }

  private read(count: number): TagChange[] {
    const out: TagChange[] = []
    if (!count) return out
    const wasm = this.wasm
    const data = new Float64Array(wasm.memory.buffer, wasm.tags_data(), count * 4)
    const ids = new Uint32Array(data.buffer, data.byteOffset, count * 8)
    for (let i = 0; i < count; i++) {
      const writer = ids[i * 8 + 5]!
      const part = writer >>> 2
      const kind = writer & 3
      const raw = data[i * 4 + 1]!
      const value = kind === STRING ? this.strings.get(raw)! : kind === BOOL ? Boolean(raw) : raw
      const row: TagChange = { t: data[i * 4]!, tag: this.tags.names[ids[i * 8 + 4]!]!, value }
      if (ids[i * 8 + 6]) row.scan = ids[i * 8 + 6]
      if (part) row.part = this.parts.names[part]!
      out.push(row)
    }
    return out
  }

  has(tag: string): boolean {
    return this.tags.ids.has(tag)
  }

  // Zero selects every writer. Even an unknown part sees controller inputs.
  private writer(part?: string): number {
    return part === undefined ? 0 : this.parts.ids.get(part) ?? 0xffffffff
  }

  valueAt(tag: string, t: number, part?: string): TagChange | undefined {
    const id = this.tags.ids.get(tag)
    return id === undefined ? undefined : this.read(this.wasm.tags_value(id, t, this.writer(part)))[0]
  }

  partTagsAt(part: string, t: number): Record<string, TagValue> {
    const id = this.parts.ids.get(part)
    if (id === undefined) return {}
    return Object.fromEntries(this.read(this.wasm.tags_snapshot(t, id)).map(c => [c.tag, c.value]))
  }

  changesOf(tag: string, from: number, to: number, part?: string): TagChange[] {
    const id = this.tags.ids.get(tag)
    return id === undefined ? [] : this.read(this.wasm.tags_range(id, this.writer(part), from, to))
  }

  clip(from: number, to: number): { start: TagChange[]; changes: TagChange[] } {
    if (!this.storage) return { start: [], changes: [] }
    const start = this.read(this.storage.tags_snapshot(from, 0))
    const changes = this.read(this.storage.tags_range(0, 0, from, to))
    return { start, changes }
  }
}
