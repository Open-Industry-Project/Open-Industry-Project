import type { BoxFrame } from '../frame'
import { LiveFrameDecoder, LiveFrameEncoder, type LiveWatchValue } from './liveFrameWire'
import { blendFrames } from './livePlayback'

export type RecordedWatch = Readonly<Record<string, LiveWatchValue>>
export interface RecordingPacket { time: number; bytes: Uint8Array; gap: boolean; key: boolean }
interface Segment { start: number; size: number; packets: RecordingPacket[] }
export interface RecordedSample { frame: BoxFrame; watch: RecordedWatch; gap: boolean }

// Account for packet objects as well as their payload. A segment always starts with a full snapshot.
const OVERHEAD = 192
const SEGMENT_SECONDS = 5
const MAX_SECONDS = 600

export class RecordingEncoder {
  private encoder = new LiveFrameEncoder()
  private start = -Infinity
  private size = 0

  encode(frame: BoxFrame, watch: RecordedWatch | null, gap: boolean, budget: number, poseRows?: Uint32Array): RecordingPacket {
    const time = frame.simTime
    let bytes = this.encoder.encode(frame, watch, poseRows)
    const key = time - this.start >= SEGMENT_SECONDS || this.size + bytes.length + OVERHEAD > budget
    if (key) {
      this.start = time
      this.size = 0
      bytes = this.encoder.snapshot()
    }
    this.size += bytes.length + OVERHEAD
    return { time, bytes, gap, key }
  }
}

export class Recording {
  private segments: Segment[] = []
  private used = 0
  private frames = 0
  private cursor?: { segment: Segment; index: number; decoder: LiveFrameDecoder; a: RecordedSample; b?: RecordedSample }
  private previous?: RecordingPacket
  constructor(readonly budget = 64 * 1024 * 1024) {}

  get start(): number { return this.segments[0]?.start ?? 0 }
  get end(): number { return this.previous?.time ?? 0 }
  get count(): number { return this.frames }
  get bytes(): number { return this.used }

  clear(): void {
    this.segments = []
    this.used = this.frames = 0
    this.previous = this.cursor = undefined
  }

  accept(packet: RecordingPacket): boolean {
    const { time, bytes, key } = packet
    if (time < this.end || bytes.length + OVERHEAD > this.budget) return false
    let segment = this.segments.at(-1)
    if (key) {
      segment = { start: time, size: 0, packets: [] }
      this.segments.push(segment)
    }
    if (!segment || segment.size + bytes.length + OVERHEAD > this.budget) return false
    this.previous = packet
    segment.packets.push(this.previous)
    segment.size += bytes.length + OVERHEAD
    this.used += bytes.length + OVERHEAD
    this.frames++
    while (this.used > this.budget || time - this.start > MAX_SECONDS) {
      const first = this.segments.shift()!
      this.used -= first.size
      this.frames -= first.packets.length
      if (this.cursor?.segment === first) this.cursor = undefined
    }
    return true
  }

  private segmentIndex(time: number): number {
    let i = this.segments.length - 1
    while (i >= 0 && this.segments[i]!.start > time) i--
    return i
  }

  /** Seek from the nearest snapshot. Forward playback decodes each delta only once. */
  sample(time: number): RecordedSample | null {
    if (!Number.isFinite(time) || time < this.start || time > this.end || !this.frames) return null
    const si = this.segmentIndex(time)
    const segment = this.segments[si]!
    const packets = segment.packets
    let i = packets.length - 1
    while (i > 0 && packets[i]!.time > time) i--
    let c = this.cursor
    if (!c || c.segment !== segment || i < c.index) {
      const decoder = new LiveFrameDecoder()
      for (let j = 0; j <= i; j++) decoder.apply(packets[j]!.bytes)
      const a = { frame: decoder.frame(), watch: decoder.watch(), gap: packets[i]!.gap }
      this.cursor = c = { segment, index: i, decoder, a }
    } else if (i > c.index) {
      // Interpolation has already applied the next packet. Decode skipped deltas without building frames.
      const decoded = c.index + (c.b ? 1 : 0)
      for (let j = decoded + 1; j <= i; j++) c.decoder.apply(packets[j]!.bytes)
      c.a = c.b && decoded === i ? c.b : { frame: c.decoder.frame(), watch: c.decoder.watch(), gap: packets[i]!.gap }
      c.b = undefined
      c.index = i
    }
    const next = packets[i + 1] ?? this.segments[si + 1]?.packets[0]
    if (!next || time === c.a.frame.simTime) return c.a
    if (next.gap) return { ...c.a, gap: true }
    if (!c.b) {
      c.decoder.apply(next.bytes)
      c.b = { frame: c.decoder.frame(), watch: c.decoder.watch(), gap: false }
    }
    // Keep discrete values and cargo membership at the earlier sample until the next sample arrives.
    const t = (next.time - time) / (next.time - c.a.frame.simTime)
    return { frame: blendFrames(c.b.frame, c.a.frame, t), watch: c.a.watch, gap: false }
  }

  adjacent(time: number, direction: -1 | 1): number {
    const i = this.segmentIndex(time)
    const packets = this.segments[i]?.packets ?? []
    if (direction > 0) return packets.find(p => p.time > time)?.time ?? this.segments[i + 1]?.start ?? this.end
    for (let j = packets.length - 1; j >= 0; j--) if (packets[j]!.time < time) return packets[j]!.time
    return this.segments[i - 1]?.packets.at(-1)?.time ?? this.start
  }

  /** Independent reader for diagnostics. Reading a history never moves the playback cursor. */
  *range(from: number, to: number): Generator<{ time: number; decoder: LiveFrameDecoder; gap: boolean }> {
    const decoder = new LiveFrameDecoder()
    for (let i = Math.max(0, this.segmentIndex(from)); i < this.segments.length; i++) {
      for (const packet of this.segments[i]!.packets) {
        if (packet.time > to) return
        decoder.apply(packet.bytes)
        if (packet.time >= from) yield { time: packet.time, decoder, gap: packet.gap }
      }
    }
  }

  /** A clip needs a snapshot for its first sample, even in the middle of a segment. */
  clip(from: number, to: number): { times: number[]; gaps: number[]; packets: Uint8Array[] } {
    const times: number[] = [], gaps: number[] = [], packets: Uint8Array[] = []
    for (const segment of this.segments) {
      let encoder: LiveFrameEncoder | undefined
      for (const packet of segment.packets) {
        if (packet.time < from) continue
        if (packet.time > to) return { times, gaps, packets }
        if (!times.length && packet !== segment.packets[0]) encoder = new LiveFrameEncoder()
        if (encoder) {
          const sample = this.sample(packet.time)!
          const delta = encoder.encode(sample.frame, sample.watch)
          packets.push(times.length ? delta : encoder.snapshot())
        } else packets.push(packet.bytes)
        times.push(packet.time)
        if (packet.gap) gaps.push(packet.time)
      }
    }
    return { times, gaps, packets }
  }
}
