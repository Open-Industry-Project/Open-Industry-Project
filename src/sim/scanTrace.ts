import { recordingInstance } from '../core/replayModule'
import type { TagValue } from '../plc/types'
import type { ScanDelta } from '../core/live/scanHistory'

export interface TraceResult {
  from: number
  initial: Record<string, TagValue>
  scans: number
  changes: { t: number; scan: number; tag: string; value: TagValue }[]
  changesOmitted?: number
  missing?: string[]
}

interface TraceModule {
  memory: WebAssembly.Memory
  trace_prepare(count: number, recording: boolean): number
  trace_drain(): void
  trace_begin(): number
  trace_scan(t: number): number
  trace_changes(): number
  trace_omitted(): number
}

/** A private instance for the requested interval. Rust reserves both buffers
 * before the first scan. Only changed text needs to survive the scan. */
export class ScanTrace {
  private readonly trace = recordingInstance() as TraceModule
  private readonly input: Float64Array
  private readonly rows: Float64Array
  private readonly text: (string | undefined)[]
  private readonly retained = new Map<number, string>()
  private readonly initial: Record<string, TagValue> = Object.create(null)
  private readonly missing: string[] = []
  private count = 0
  private scans = 0

  private published = false

  constructor(private readonly names: readonly string[], initial: readonly (TagValue | undefined)[], private from: number, recording = false) {
    if (!names.length || names.length > 64 || names.length !== initial.length) throw Error('Select 1 to 64 PLC variables')
    const ptr = this.trace.trace_prepare(names.length, recording)
    const { buffer } = this.trace.memory
    this.input = new Float64Array(buffer, ptr, 3 * names.length)
    this.rows = new Float64Array(buffer, this.trace.trace_changes())
    this.text = new Array<string | undefined>(names.length).fill(undefined)
    this.pack(initial)
    if (!this.trace.trace_begin()) throw Error('Selected PLC values are too large to trace together')
    for (let i = 0; i < names.length; i++) {
      const value = initial[i]
      if (value === undefined) this.missing.push(names[i]!)
      else this.initial[names[i]!] = value
    }
  }

  private pack(values: readonly (TagValue | undefined)[]) {
    const slots = this.input
    for (let i = 0; i < this.names.length; i++) {
      const value = values[i]
      const j = i * 3
      slots[j + 2] = this.names[i]!.length + (typeof value === 'string' ? value.length : 0)
      if (typeof value === 'string') {
        slots[j] = 3
        if (value !== this.text[i]) {
          slots[j + 1] = this.scans
          this.text[i] = value
        }
      } else {
        this.text[i] = undefined
        slots[j] = value === undefined ? 0 : typeof value === 'boolean' ? 2 : 1
        slots[j + 1] = Number(value)
      }
    }
  }

  scan(time: number, values: readonly (TagValue | undefined)[]) {
    // A release due at the current boundary may still be waiting for the next physics step.
    this.from = Math.min(this.from, time)
    this.scans++
    this.pack(values)
    const count = this.trace.trace_scan(time)
    if (count < 0) throw Error('Invalid PLC trace columns')
    for (; this.count < count; this.count++) {
      const at = this.count * 5
      if (this.rows[at + 3] === 3) this.retained.set(at, this.text[this.rows[at + 2]!]!)
    }
  }

  finish(): TraceResult {
    const changes: TraceResult['changes'] = []
    for (let i = 0; i < this.count * 5; i += 5) {
      const kind = this.rows[i + 3]
      const raw = this.rows[i + 4]!
      changes.push({
        t: this.rows[i]!, scan: this.rows[i + 1]!, tag: this.names[this.rows[i + 2]!]!,
        value: kind === 3 ? this.retained.get(i)! : kind === 2 ? !!raw : raw,
      })
    }
    const omitted = this.trace.trace_omitted()
    return {
      from: this.from, initial: this.initial, scans: this.scans, changes,
      ...(omitted && { changesOmitted: omitted }),
      ...(this.missing.length && { missing: this.missing }),
    }
  }

  drain(through: number): ScanDelta {
    const { from, initial, missing, changes, changesOmitted } = this.finish()
    const to = Math.max(through, from)
    const batch: ScanDelta = changesOmitted
      ? { from, to, changes: [], changesOmitted: changes.length + changesOmitted }
      : { from, to, changes, ...(!this.published && { initial, missing }) }
    this.trace.trace_drain()
    this.count = 0
    this.retained.clear()
    this.published = true
    this.from = to
    return batch
  }
}
