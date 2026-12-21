import type { ComponentIR } from '../core/parts/componentIR'
import type { PartRuntime } from '../core/signalModule'
import type { ComponentSchedule } from './componentSchedule'

// engine/signals/src/schedule/world.rs. The first word of each row belongs
// to the sparse queue. The next two form the ordinary device result.
export const WORLD_WORDS = 12
const enum Field { Queue, Flags, Value, Owner, Kind, Index, Stroke, NC, Queued, Position, On, Moving }

/** Scalar device outputs stay resident between scans. Only Rust selects
 * attachments for which the host must refresh a named table or wake a rig. */
export class WorldCommands {
  constructor(private readonly runtime: PartRuntime) {}

  private data: Float64Array = new Float64Array(0)
  private words = 0
  private count = 0
  private issued = false

  get results(): Float64Array {
    // Clock or drive allocation can grow the dispatcher's Wasm memory.
    if (this.data.length !== this.words) {
      const p = this.runtime.schedule_world_buffer(this.words)
      this.data = new Float64Array(this.runtime.memory.buffer, p, this.words)
    }
    return this.data
  }

  clear(): void {
    this.count = 0
    this.results.fill(0)
  }

  detach(row: number): void {
    const at = row * WORLD_WORDS
    if (at < this.words) this.results[at + Field.Owner] = 0
  }

  bind(row: number, attachment: number, ir: ComponentIR, signal: number): void {
    const at = row * WORLD_WORDS
    if (at >= this.words) this.words = ir.code.length * WORLD_WORDS
    const d = this.results
    const op = ir.ops[row]!
    d[at + Field.Flags] = 0
    d[at + Field.Owner] = attachment + 1
    d[at + Field.Kind] = ir.code[row]!
    d[at + Field.Index] = 'joint' in op ? ir.motion[row]! : signal
    d[at + Field.Stroke] = 'joint' in op ? op.stroke : NaN
    d[at + Field.NC] = ir.nc[row]!
    this.enqueue(row, signal)
  }

  enqueue(row: number, signal: number): void {
    const at = row * WORLD_WORDS
    if (at >= this.words) return
    const d = this.results
    if (!d[at + Field.Owner]) return
    if (Number.isNaN(d[at + Field.Stroke])) d[at + Field.Index] = signal
    if (d[at + Field.Queued]) return
    d[at + Field.Queued] = 1
    d[this.count++ * WORLD_WORDS + Field.Queue] = row
  }

  advance(s: ComponentSchedule): void {
    if (!this.count) return
    const d = this.results
    const runtime = this.runtime
    for (let i = 0; i < this.count; i++) {
      const row = d[i * WORLD_WORDS + Field.Queue]!
      const at = row * WORLD_WORDS
      if (!d[at + Field.Owner]) continue
      const index = d[at + Field.Index]!
      const bit = Number.isNaN(d[at + Field.Stroke])
      d[at + Field.Position] = bit ? 1 : s.positions[index]!
      d[at + Field.On] = bit ? Number(s.bit(row)) : s.on[index]!
      d[at + Field.Moving] = bit ? 0 : s.moving[index]!
      s.dirty[row] = 0
    }
    this.count = runtime.schedule_world_tick(this.count)
    if (this.count < 0) throw Error('Invalid world command layout')
    this.issued = true
  }

  finish(): void {
    if (!this.issued) return
    this.issued = false
    this.runtime.schedule_world_finish()
  }
}
