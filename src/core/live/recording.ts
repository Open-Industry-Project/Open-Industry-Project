import { recordingInstance, replayModule } from '../replayModule'
import type { BoxFrame } from '../frame'
import { LiveFrameDecoder, LiveFrameEncoder, type LiveWatchValue } from './liveFrameWire'
import { blendFrames } from './livePlayback'
import { TagChangeHistory } from './tagChanges'
import { ScanHistory } from './scanHistory'

export type RecordedWatch = Readonly<Record<string, LiveWatchValue>>
export interface RecordingPacket { time: number; bytes: Uint8Array; gap: boolean; key: boolean }
export interface RecordedSample { frame: BoxFrame; watch: RecordedWatch; gap: boolean }

interface Timing {
  needs_key(start: number, time: number, size: number, length: number, budget: number): number
  packet_size(length: number): number
}

interface Timeline {
  first_packet(): number
  packet_count(): number
  history_bytes(): number
  packet_after(time: number): number
  packet_before(time: number): number
  packet_time(id: number): number
  packet_gap(id: number): number
  packet_key(id: number): number
  memory: { buffer: ArrayBuffer }
  forget_packets(time: number): void
  append_packet(time: number, length: number, key: boolean, gap: boolean, budget: number): number
  packet_ptr(id: number): number
  packet_len(id: number): number
}

export class RecordingEncoder {
  private encoder = new LiveFrameEncoder('recording')
  private start = -Infinity
  private size = 0

  encode(frame: BoxFrame, watch: RecordedWatch | null, gap: boolean, budget: number, poseRows?: Uint32Array, patch?: Partial<BoxFrame>): RecordingPacket {
    const time = frame.simTime
    let bytes = this.encoder.encode(frame, watch, poseRows, patch)
    const timing = replayModule() as Timing
    const key = !!timing.needs_key(this.start, time, this.size, bytes.length, budget)
    if (key) {
      this.start = time
      this.size = 0
      bytes = this.encoder.snapshot()
    }
    this.size += timing.packet_size(bytes.length)
    return { time, bytes, gap, key }
  }
}

export class Recording {
  readonly tags = new TagChangeHistory()
  readonly scans = new ScanHistory()
  private storage?: Timeline
  private cursor?: { key: number; index: number; decoder: LiveFrameDecoder; a: RecordedSample; b?: RecordedSample }
  constructor(readonly budget = 64 * 1024 * 1024) {}

  get start(): number { return this.storage ? this.storage.packet_time(this.storage.first_packet()) : 0 }
  get end(): number { return this.storage ? this.storage.packet_time(this.storage.first_packet() + this.count - 1) : 0 }
  get count(): number { return this.storage?.packet_count() ?? 0 }
  get bytes(): number { return this.storage?.history_bytes() ?? 0 }

  clear(): void {
    this.storage = this.cursor = undefined
    this.tags.clear()
    this.scans.clear()
  }

  /** Drop every sample, tag change and scan at or after `time`. The next packet has to be a key. */
  forget(time: number): void {
    this.cursor = undefined
    this.storage?.forget_packets(time)
    if (!this.count) this.storage = undefined
    this.tags.forget(time)
    this.scans.forget(time)
  }

  accept({ time, bytes, key, gap }: RecordingPacket): boolean {
    const h = this.storage ?? recordingInstance() as Timeline
    const ptr = h.append_packet(time, bytes.length, key, gap, this.budget)
    if (!ptr) return false
    new Uint8Array(h.memory.buffer, ptr, bytes.length).set(bytes)
    this.storage = h
    if (this.cursor && this.cursor.key < h.first_packet()) this.cursor = undefined
    if (this.start > this.tags.exactFrom) this.tags.trimBefore(this.start)
    this.scans.trimBefore(this.start)
    return true
  }

  /** Seek from the nearest snapshot. Forward playback decodes each delta only once. */
  sample(time: number): RecordedSample | null {
    const h = this.storage
    if (!h || !Number.isFinite(time) || time < this.start || time > this.end) return null
    const i = h.packet_after(time) - 1
    const key = h.packet_key(i)
    let c = this.cursor
    if (!c || c.key !== key || i < c.index) {
      const decoder = new LiveFrameDecoder()
      for (let j = key; j <= i; j++) decoder.apply(packet(h, j))
      const a = { frame: decoder.frame(), watch: decoder.watch(), gap: !!h.packet_gap(i) }
      this.cursor = c = { key, index: i, decoder, a }
    } else if (i > c.index) {
      const decoded = c.index + (c.b ? 1 : 0)
      for (let j = decoded + 1; j <= i; j++) c.decoder.apply(packet(h, j))
      c.a = c.b && decoded === i ? c.b : { frame: c.decoder.frame(), watch: c.decoder.watch(), gap: !!h.packet_gap(i) }
      c.b = undefined
      c.index = i
    }
    if (time === h.packet_time(i) || i + 1 >= h.first_packet() + this.count) return c.a
    if (h.packet_gap(i + 1)) return { ...c.a, gap: true }
    if (!c.b) {
      c.decoder.apply(packet(h, i + 1))
      c.b = { frame: c.decoder.frame(), watch: c.decoder.watch(), gap: false }
    }
    const next = h.packet_time(i + 1)
    const t = (next - time) / (next - h.packet_time(i))
    return { frame: blendFrames(c.b.frame, c.a.frame, t), watch: c.a.watch, gap: false }
  }

  adjacent(time: number, direction: -1 | 1): number {
    const h = this.storage
    if (!h) return 0
    const i = direction > 0 ? h.packet_after(time) : h.packet_before(time) - 1
    return h.packet_time(Math.max(h.first_packet(), Math.min(h.first_packet() + this.count - 1, i)))
  }

  /** Independent diagnostics can yield while the oldest snapshot expires. */
  *range(from: number, to: number): Generator<{ time: number; decoder: LiveFrameDecoder; gap: boolean }> {
    const h = this.storage
    if (!h || from > this.end || from > to) return
    const decoder = new LiveFrameDecoder()
    const limit = h.packet_after(to)
    for (let i = h.packet_key(h.packet_before(from)); i < limit; i++) {
      if (i < h.first_packet()) i = h.first_packet()
      if (i >= limit) break
      decoder.apply(packet(h, i))
      const time = h.packet_time(i)
      if (time >= from) yield { time, decoder, gap: !!h.packet_gap(i) }
    }
  }

  /** Re-encode only the leading partial segment. Exports must outlive Wasm memory growth. */
  clip(from: number, to: number): { times: number[]; gaps: number[]; packets: Uint8Array[] } {
    const times: number[] = [], gaps: number[] = [], packets: Uint8Array[] = []
    const h = this.storage
    if (!h) return { times, gaps, packets }
    let encoder: LiveFrameEncoder | undefined
    const limit = h.packet_after(to)
    for (let i = h.packet_before(from); i < limit; i++) {
      const time = h.packet_time(i)
      if (h.packet_key(i) === i) encoder = undefined
      else if (!times.length) encoder = new LiveFrameEncoder('recording')
      if (encoder) {
        const sample = this.sample(time)!
        const delta = encoder.encode(sample.frame, sample.watch)
        packets.push(times.length ? delta : encoder.snapshot())
      } else packets.push(packet(h, i).slice())
      times.push(time)
      if (h.packet_gap(i)) gaps.push(time)
    }
    return { times, gaps, packets }
  }
}

/** Valid until the next append. Decoding uses separate Wasm memory. */
function packet(h: Timeline, i: number): Uint8Array {
  return new Uint8Array(h.memory.buffer, h.packet_ptr(i), h.packet_len(i))
}
