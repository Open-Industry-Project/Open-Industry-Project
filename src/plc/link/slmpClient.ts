// SLMP answers arrive in request order, without transaction IDs. The host
// owns the TCP stream and timing. Rust plans each poll and validates each reply.
import type { SlmpClientIo, SlmpPoint } from '../../core/io/slmpIo'
import type { TagValue } from '../types'
import { codec, numeric, responseFrameSize, SlmpError, type SlmpItem, SlmpPort, writeRuns } from './slmpWire'

export {
  buildBatchRead, buildBatchWrite, decodeSlmpWords, describeSlmpItem, encodeSlmpWords, MAX_BITS, MAX_WORDS,
  packBits, parseResponse, readRuns, responseFrameSize, SlmpError, type SlmpItem, type SlmpResponse, unpackBits, writeRuns,
} from './slmpWire'

/**
 * One connection's byte stream. `frame` passes a request through and remembers the order requests went out;
 * `push` takes received bytes and returns the whole answers in them (TCP delivers bytes, not frames). SLMP
 * carries no request id and answers in order, so an answer takes the oldest request still unanswered: a late
 * answer to a request that already timed out is dropped there instead of reaching the next one.
 */
export class SlmpStream {
  #pending = new Uint8Array(0)
  #outstanding: number[] = []
  /** set once the stream carried something that is not a 3E answer; the host should close the connection */
  error: string | null = null

  frame(request: Uint8Array, key: number): Uint8Array {
    this.#outstanding.push(key)
    return request
  }

  push(chunk: Uint8Array): { key: number; response: Uint8Array }[] {
    if (this.error) return []
    const buf = new Uint8Array(this.#pending.length + chunk.length)
    buf.set(this.#pending)
    buf.set(chunk, this.#pending.length)
    const out: { key: number; response: Uint8Array }[] = []
    let at = 0
    // two bytes are enough to know whether this is a 3E answer
    while (buf.length - at >= 2) {
      const left = buf.subarray(at)
      const size = responseFrameSize(left)
      if (size === 0) {
        this.error = codec().message()
        break
      }
      if (left.length < size) break
      const key = this.#outstanding.shift()
      if (key !== undefined) out.push({ key, response: left.slice(0, size) })
      at += size
    }
    this.#pending = buf.slice(at)
    return out
  }
}

// ---- the poller ----

export interface SlmpStats {
  reads: number
  writes: number
  /** requests the CPU refused, or answered wrongly */
  refused: number
}

/** "12 read and 12 write requests" for the dock. */
export function describeSlmpStats(s: SlmpStats): string {
  if (s.reads + s.writes === 0) return 'no requests'
  return `${s.reads} read and ${s.writes} write requests${s.refused ? `, ${s.refused} refused` : ''}`
}

/**
 * The table applied to a CPU's devices: scene tags in, PLC-written tags out, with the same surface as the
 * Modbus client's and S7's pollers so a loop can drive any of them. `poll` moves one cycle: write what the
 * parts report, then read what the PLC drives, each as batch requests covering runs of devices.
 *
 * `transact` sends one request and resolves with the answer to it; the host owns the connection and its
 * framing (SlmpStream). SLMP has no session to set up.
 */
export class SlmpPoller {
  readonly stats: SlmpStats = { reads: 0, writes: 0, refused: 0 }
  /** completed poll cycles */
  cycles = 0
  readonly #toPlc: SlmpPoint[]
  readonly #fromPlc: SlmpPoint[]
  readonly #port: SlmpPort
  #busy = false

  constructor(readonly io: SlmpClientIo) {
    this.#toPlc = io.points.filter((p) => p.dir === 'toPlc')
    this.#fromPlc = io.points.filter((p) => p.dir === 'fromPlc')
    if (this.#toPlc.length + this.#fromPlc.length !== io.points.length) throw new SlmpError('invalid SLMP point direction')
    this.#port = new SlmpPort([...this.#toPlc, ...this.#fromPlc])
  }

  drivenTags(): string[] {
    return this.#fromPlc.map((p) => p.tag)
  }

  /** Tags omitted by the scene retain their last value. Never send a tag before its first report. */
  writeSimTags(tags: Readonly<Record<string, TagValue>>): void {
    for (let i = 0; i < this.#toPlc.length; i++) {
      const tag = this.#toPlc[i]!.tag
      const v = tags[tag]
      if (v !== undefined && Object.hasOwn(tags, tag)) this.#port.values[i] = numeric(v)
    }
  }

  /** The last complete reply image, initially false or zero. */
  plcTags(): Record<string, TagValue> {
    const out: Record<string, TagValue> = {}
    for (let i = 0; i < this.#fromPlc.length; i++) {
      const p = this.#fromPlc[i]!
      const n = this.#port.values[this.#toPlc.length + i]!
      out[p.tag] = p.type === 'BOOL' ? n !== 0 : n
    }
    return out
  }

  offTags(): Record<string, TagValue> {
    const out: Record<string, TagValue> = {}
    for (const p of this.#fromPlc) out[p.tag] = p.type === 'BOOL' ? false : 0
    return out
  }

  /** Inspect the pending writes without disturbing the cycle in flight. */
  writeItems(): SlmpItem[] {
    const points: { point: SlmpPoint; value: number }[] = []
    for (let i = 0; i < this.#toPlc.length; i++) {
      const value = this.#port.values[i]!
      if (!Number.isNaN(value)) points.push({ point: this.#toPlc[i]!, value })
    }
    return writeRuns(points)
  }

  /** A refusal or transport error leaves all published tags at the previous cycle. */
  async poll(transact: (pdu: Uint8Array) => Promise<Uint8Array>): Promise<void> {
    if (this.#busy) throw new SlmpError('an SLMP poll is already in progress')
    const { wasm, output } = this.#port
    this.#busy = true
    try {
      wasm.begin()
      for (let size = wasm.next(); size; size = wasm.next()) {
        this.stats[size > 0 ? 'writes' : 'reads']++
        this.#port.accept(await transact(output.slice(0, Math.abs(size))), size > 0)
      }
      wasm.publish()
      this.cycles++
    } catch (error) {
      this.stats.refused++
      throw error
    } finally {
      this.#busy = false
    }
  }
}
