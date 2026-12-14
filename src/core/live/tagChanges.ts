// Every change of a tag at the boundary between the parts and the controllers, at the step it happened: what the
// parts were handed (the program's outputs and the links' values) and what each part wrote (its sensors and
// feedback). The recording's frames are sampled about 20 times a second and can miss a pulse one scan long. This
// history cannot: the sim worker logs each change on its step (sim/behaviorBus.ts) and ships them with every frame.
//
// It is small. The demo cell changes about nine tags a simulated second across 73 tags, so ten minutes is a few
// thousand entries. The program's own variables are not here: a large program holds half a million of them, and
// the Watch sample in the recording frames covers the ones a person asked for.

export type TagValue = number | boolean | string

/** One change. `part` is the part that wrote the tag; absent, a controller or a link wrote it for the parts to read. */
export interface TagChange {
  /** sim time (s) of the step the parts saw the value or wrote it */
  t: number
  tag: string
  value: TagValue
  part?: string
}

/** A history keeps at most this many changes, dropping the oldest. Far above what a line produces in ten minutes. */
export const MAX_TAG_CHANGES = 500_000

const keyOf = (c: Pick<TagChange, 'tag' | 'part'>): string => (c.part === undefined ? '\u0000' : c.part + '\u0000') + c.tag

/** Whether a change answers for `tag` as `part` asked: a part's own writes, or the value every part is handed. */
function matches(c: TagChange, tag: string, part: string | undefined): boolean {
  return c.tag === tag && (part === undefined || c.part === undefined || c.part === part)
}

export class TagChangeHistory {
  private list: TagChange[] = []
  // The last value of every tag from before the kept changes: what was dropped, folded down to the value it left. With
  // it a value is known at any time from `exactFrom` on, however old its last change.
  private base = new Map<string, TagChange>()
  private recording = true
  /** sim time (s) from which values are exact: 0 for a whole run, later once old changes were dropped or recording was
   *  off for a while */
  exactFrom = 0

  get count(): number {
    return this.list.length
  }

  clear(): void {
    this.list = []
    this.base.clear()
    this.exactFrom = 0
  }

  /** While off, only the latest value of each tag is kept, so the values are known again the moment recording resumes. */
  record(on: boolean, now: number): void {
    if (on === this.recording) return
    this.recording = on
    if (on) this.exactFrom = Math.max(this.exactFrom, now)
  }

  accept(changes: readonly TagChange[]): void {
    if (!this.recording) {
      for (const c of changes) this.base.set(keyOf(c), c)
      return
    }
    for (const c of changes) this.list.push(c)
    if (this.list.length > MAX_TAG_CHANGES) this.fold(this.list.length - MAX_TAG_CHANGES * 0.75)
  }

  /** Drop the changes before `t` (the recording let its older frames go), keeping the values they left. */
  trimBefore(t: number): void {
    let n = 0
    while (n < this.list.length && this.list[n]!.t < t) n++
    if (n > 0) this.fold(n)
    this.exactFrom = Math.max(this.exactFrom, t)
  }

  private fold(n: number): void {
    const gone = this.list.splice(0, Math.ceil(n))
    for (const c of gone) this.base.set(keyOf(c), c)
    // the folded values hold from the last change dropped: a time before it would need what was dropped
    if (gone.length) this.exactFrom = Math.max(this.exactFrom, gone[gone.length - 1]!.t)
  }

  /** whether this history knows the tag at all */
  has(tag: string): boolean {
    for (const c of this.base.values()) if (c.tag === tag) return true
    return this.list.some((c) => c.tag === tag)
  }

  /** The value at time `t` (the last change at or before it), or undefined when the tag had none by then. */
  valueAt(tag: string, t: number, part?: string): TagChange | undefined {
    for (let i = this.upTo(t) - 1; i >= 0; i--) {
      const c = this.list[i]!
      if (matches(c, tag, part)) return c
    }
    let found: TagChange | undefined
    for (const c of this.base.values()) if (matches(c, tag, part) && (!found || c.t > found.t)) found = c
    return found
  }

  /** Every tag a part wrote, with its value at time `t`. */
  partTagsAt(part: string, t: number): Record<string, TagValue> {
    const out: Record<string, TagValue> = {}
    const seen = new Set<string>()
    for (let i = this.upTo(t) - 1; i >= 0; i--) {
      const c = this.list[i]!
      if (c.part !== part || seen.has(c.tag)) continue
      seen.add(c.tag)
      out[c.tag] = c.value
    }
    for (const c of this.base.values()) if (c.part === part && !seen.has(c.tag)) out[c.tag] = c.value
    return out
  }

  /** The changes of one tag in [from, to], oldest first. */
  changesOf(tag: string, from: number, to: number, part?: string): TagChange[] {
    const out: TagChange[] = []
    for (let i = this.upTo(from - 1e-9); i < this.list.length; i++) {
      const c = this.list[i]!
      if (c.t > to) break
      if (matches(c, tag, part)) out.push(c)
    }
    return out
  }

  /** For an export: the value of every tag at `from`, and each change after it up to `to`. */
  clip(from: number, to: number): { start: TagChange[]; changes: TagChange[] } {
    const first = this.upTo(from)
    const last = new Map(this.base)
    for (let i = 0; i < first; i++) last.set(keyOf(this.list[i]!), this.list[i]!)
    const changes: TagChange[] = []
    for (let i = first; i < this.list.length && this.list[i]!.t <= to; i++) changes.push(this.list[i]!)
    return { start: [...last.values()], changes }
  }

  /** index past the last change at or before `t` (the list is in time order) */
  private upTo(t: number): number {
    let lo = 0
    let hi = this.list.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.list[mid]!.t <= t) lo = mid + 1
      else hi = mid
    }
    return lo
  }
}
