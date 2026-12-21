import type { FrameDressing } from '../core/frame'

type Snapshot = readonly Readonly<FrameDressing>[]
type Entry = { value: FrameDressing; index: number }
interface Delta { token: object; from?: object; rows?: number[] }

// Tokens let each encoder detect skipped snapshots without retaining old frames.
const deltas = new WeakMap<Snapshot, Delta>()
export function dressingDelta(snapshot: Snapshot): Delta | undefined {
  return deltas.get(snapshot)
}

/** The anchor and dressing maps define wire order. Writers hand over a new
 * value on every update. Published arrays and their entries stay read-only. */
export class CargoDressings {
  private readonly anchors = new Map<number, Map<string, Entry>>()
  private readonly webs = new Set<Entry>()
  private readonly dirty = new Set<Entry>()
  private published?: FrameDressing[]

  get(anchor: number, id: string): FrameDressing | undefined {
    return this.anchors.get(anchor)?.get(id)?.value
  }

  set(value: FrameDressing): void {
    let group = this.anchors.get(value.anchor)
    if (!group) this.anchors.set(value.anchor, group = new Map())
    let entry = group.get(value.id)
    if (!entry) {
      entry = { value, index: -1 }
      group.set(value.id, entry)
      this.published = undefined
    } else {
      entry.value = value
      if (this.published) this.dirty.add(entry)
    }
    if (value.web) this.webs.add(entry)
    else this.webs.delete(entry)
  }

  delete(anchor: number): void {
    const group = this.anchors.get(anchor)
    if (!group) return
    for (const entry of group.values()) this.webs.delete(entry)
    this.anchors.delete(anchor)
    this.published = undefined
    this.dirty.clear()
  }

  clearWebs(): void {
    if (!this.webs.size) return
    for (const entry of this.webs) {
      const next = { ...entry.value }
      delete next.web
      entry.value = next
      if (this.published) this.dirty.add(entry)
    }
    this.webs.clear()
  }

  snapshot(): Snapshot | undefined {
    if (!this.anchors.size) return undefined
    if (this.published && !this.dirty.size) return this.published
    if (!this.published) {
      const all: FrameDressing[] = []
      for (const group of this.anchors.values()) {
        for (const entry of group.values()) entry.index = all.push(entry.value) - 1
      }
      deltas.set(all, { token: {} })
      this.published = all
    } else {
      const next = this.published.slice()
      const rows: number[] = []
      for (const entry of this.dirty) {
        next[entry.index] = entry.value
        rows.push(entry.index)
      }
      rows.sort((a, b) => a - b)
      deltas.set(next, { token: {}, from: deltas.get(this.published)!.token, rows })
      this.published = next
    }
    this.dirty.clear()
    return this.published
  }
}
