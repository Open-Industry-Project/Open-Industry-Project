// The simulator as an S7 client over PUT/GET. Rust (engine/s7) owns stream
// reassembly, request and answer validation, polling plans and process images.
// The editor owns the socket, tag names, connection lifecycle and diagnostics.
import type { S7ClientIo, S7Point } from '../../core/io/s7Io'
import type { TagValue } from '../types'
import { kindOf, S7Error, S7Kernel } from './s7Kernel'
import type { S7Item } from './s7Kernel'

export { S7Error }
export type { S7Item }

// Stateless utilities share one instance. Each live stream and poller is isolated.
const codec = new S7Kernel()
export const MAX_ITEMS = codec.wasm.s7_max_items()
export const REQUESTED_PDU = codec.wasm.s7_requested_pdu()
const MIN_PDU = codec.wasm.s7_min_pdu()

export function connectRequest(rack: number, slot: number): Uint8Array {
  codec.wasm.s7_connect(rack, slot)
  return codec.output().slice()
}

/** What the stream carried: the connection confirmed or refused, or an S7 PDU. */
export type S7Frame = { kind: 'confirm' } | { kind: 'refused' } | { kind: 'pdu'; pdu: Uint8Array }

export class S7Stream {
  readonly #kernel = new S7Kernel()
  error: string | null = null

  frame(pdu: Uint8Array): Uint8Array {
    const k = this.#kernel
    k.input(pdu)
    checked(k.wasm.s7_frame())
    return k.output().slice()
  }

  push(chunk: Uint8Array): S7Frame[] {
    const k = this.#kernel
    const frames: S7Frame[] = []
    for (let at = 0; at < chunk.length && !this.error; at += 0xffff) {
      k.input(chunk.length <= 0xffff ? chunk : chunk.subarray(at, at + 0xffff))
      const status = k.wasm.s7_push()
      // A complete frame may precede a malformed one in the same chunk.
      const events = k.output()
      for (let i = 0; i < events.length;) {
        const kind = events[i++]
        if (kind === 0) frames.push({ kind: 'confirm' })
        else if (kind === 1) frames.push({ kind: 'refused' })
        else {
          const size = events[i]! + (events[i + 1]! << 8)
          i += 2
          frames.push({ kind: 'pdu', pdu: events.slice(i, i + size) })
          i += size
        }
      }
      if (status) this.error = failure(status).message
    }
    return frames
  }
}

/**
 * The header error classes and codes a CPU answers with, in words. 0x8104 is the one a person meets: it is how a
 * 1200/1500 answers every read and write while PUT/GET is off, which is a new CPU's default. That is what snap7's
 * users report from the field; it has not been measured from this client yet (no CPU on the bench, see
 * scripts/s7-loop.mjs), so if a real CPU answers otherwise, this table is what to correct.
 */
const HEADER_ERRORS: Record<number, string> = {
  0x8104: "the CPU does not allow it. On an S7-1200/1500 that means PUT/GET is off: turn on 'Permit access with PUT/GET communication from remote partner' in the CPU's settings and download the hardware configuration (Siemens' documentation shows where)",
  0x8500: 'the request was larger than the PDU the CPU agreed to',
}

/** The return codes of one item. */
const ITEM_ERRORS: Record<number, string> = {
  0x01: 'a hardware fault',
  0x03: "access is not allowed (the CPU's protection level refuses it)",
  0x05: "the address is out of range: the CPU's memory area is smaller than that",
  0x06: 'the CPU does not support that data type',
  0x07: 'the data type is inconsistent',
  0x0a: 'that object does not exist',
}

/**
 * Why the CPU refused one item, in words. A data block gets its own two: a DB address that does not exist is, nearly
 * always, a DB with "Optimized block access" ticked (TIA Portal's default for a new DB), whose variables have no byte
 * offsets for PUT/GET to address. As with 0x8104, which code an optimized DB answers with is what snap7's users report
 * (0x05, address out of range), not yet measured from this client; both codes name the cause, so either reads right.
 */
function itemError(it: S7Item, rc: number): string {
  if (it.area === 'DB' && (rc === 0x05 || rc === 0x0a)) {
    const where = rc === 0x0a ? `the CPU has no DB${it.db} it lets a client reach` : `DB${it.db} has no byte ${it.byte}`
    return `${where}. A data block read or written over PUT/GET must exist and must NOT use optimized block access: turn off 'Optimized block access' for DB${it.db}, compile and download (its variables then sit at the offsets the DB's table shows)`
  }
  return ITEM_ERRORS[rc] ?? `return code ${hex(rc, 2)}`
}

function hex(n: number, digits: number): string {
  return `0x${n.toString(16).toUpperCase().padStart(digits, '0')}`
}

/** "I80.4", "QB80-83", "DB10.DBX0.0", "DB10.DBB4-7": where an item sits, in the S7 spelling. */
export function describeItem(it: S7Item): string {
  const area = it.area === 'DB' ? `DB${it.db}.DB` : it.area
  if (it.bit !== undefined) return it.area === 'DB' ? `${area}X${it.byte}.${it.bit}` : `${area}${it.byte}.${it.bit}`
  return it.length === 1 ? `${area}B${it.byte}` : `${area}B${it.byte}-${it.byte + it.length - 1}`
}

// Error records from engine/s7/src/wasm.rs. Only a refused job needs
// address descriptions, which can otherwise dominate a wide read.
function failure(status: number, op?: 'read' | 'write', items: readonly S7Item[] = [], describe = describeItem): S7Error {
  const code = status & 0xffff
  const item = items[(status >>> 16) & 0xff]!
  const what = op ? `a ${op} of ${items.map(describe).join(', ')}` : 'the setup of communication'
  switch (status >>> 24) {
    case 1: return new S7Error('invalid S7 address, size or request')
    case 2: return new S7Error('S7 message or point table exceeds its limit')
    case 3: return new S7Error(`a frame began with ${code}, not TPKT's 3`)
    case 4: return new S7Error(`a TPKT frame declared ${code} bytes, too short to carry anything`)
    case 5: return new S7Error('invalid COTP data header')
    case 6: return new S7Error(`the CPU answered ${what} with something that is not an S7 PDU`)
    case 7: return new S7Error(`the CPU answered ${what} with a PDU of type ${code}, not an answer`)
    case 8: return new S7Error(`the CPU refused ${what} (error ${hex(code, 4)}): ${HEADER_ERRORS[code] ?? 'an error this client does not know'}`, code)
    case 9: return new S7Error(`the CPU answered ${what} with another job's reference`)
    case 10: return new S7Error(`the CPU answered ${what} with function ${hex(code, 2)}`)
    case 11: return new S7Error('the CPU answered the setup of communication without a PDU size')
    case 12: return new S7Error(`the CPU answered a ${op} of ${items.length} item(s) with ${code}`)
    case 13: return new S7Error(`the CPU's answer to a ${op} of ${describe(item)} ends early`)
    case 14: return new S7Error(`the CPU refused a ${op} of ${describe(item)}: ${itemError(item, code)}`, code)
    case 15: return new S7Error(`the CPU answered a read of ${item.length} byte(s) at ${describe(item)} with ${code}`)
    case 16: return new S7Error(`the CPU answered ${what} with inconsistent lengths`)
    default: return new S7Error('unexpected S7 job sequence')
  }
}

function checked(status: number): number {
  if (status > 0xffff) throw failure(status)
  return status
}

export function setupRequest(ref: number, pdu = REQUESTED_PDU): Uint8Array {
  codec.wasm.s7_setup(ref, pdu)
  return codec.output().slice()
}

export function readSetupAnswer(res: Uint8Array, ref: number): number {
  codec.input(res)
  return checked(codec.wasm.s7_setup_answer(ref))
}

export function readRequest(ref: number, items: readonly S7Item[]): Uint8Array {
  codec.put(items)
  checked(codec.wasm.s7_request_items(false, ref))
  return codec.output().slice()
}

export function writeRequest(ref: number, items: readonly S7Item[]): Uint8Array {
  codec.put(items)
  codec.putPayload(items)
  checked(codec.wasm.s7_request_items(true, ref))
  return codec.output().slice()
}

export function readReadAnswer(res: Uint8Array, ref: number, items: readonly S7Item[], describe: (it: S7Item) => string): Uint8Array[] {
  codec.put(items)
  codec.input(res)
  const status = codec.wasm.s7_answer_items(false, ref)
  if (status) throw failure(status, 'read', items, describe)
  const bytes = codec.output()
  let at = 0
  return items.map(item => {
    const value = bytes.slice(at, at + item.length)
    at += item.length
    return value
  })
}

export function readWriteAnswer(res: Uint8Array, ref: number, items: readonly S7Item[], describe: (it: S7Item) => string): void {
  codec.put(items)
  codec.input(res)
  const status = codec.wasm.s7_answer_items(true, ref)
  if (status) throw failure(status, 'write', items, describe)
}

export function maxReadBytes(pdu: number): number {
  return codec.wasm.s7_max_read_bytes(pdu)
}

export function readRuns(points: readonly S7Point[], pdu: number): S7Item[] {
  codec.put(points)
  checked(codec.wasm.s7_runs(pdu))
  return codec.items()
}

export function encodeS7Value(p: S7Point, v: TagValue): Uint8Array {
  checked(codec.wasm.s7_encode(kindOf(p), Number(v)))
  return codec.output().slice()
}

export function decodeS7Value(p: S7Point, bytes: Uint8Array, at: number): boolean | number {
  codec.input(bytes.subarray(at, at + 4))
  checked(codec.wasm.s7_decode(kindOf(p), p.bit ?? 0))
  const value = codec.wasm.s7_value()
  return p.type === 'BOOL' ? !!value : value
}

export interface S7Stats {
  reads: number
  writes: number
  /** jobs the CPU refused, or answered wrongly */
  refused: number
}

/** "12 read and 12 write jobs" for the dock. */
export function describeS7Stats(s: S7Stats): string {
  if (s.reads + s.writes === 0) return 'no requests'
  return `${s.reads} read and ${s.writes} write jobs${s.refused ? `, ${s.refused} refused` : ''}`
}

/**
 * The table applied to a CPU's memory: scene tags in, PLC-written tags out, with the same surface as the Modbus
 * client's ModbusPoller so a loop can drive either. `handshake` opens the S7 session on a fresh connection, and
 * `poll` moves one cycle.
 *
 * `transact` sends one S7 PDU and resolves with the answer that carries the same reference; the host owns the
 * connection and its framing (S7Stream).
 */
export class S7Poller {
  readonly stats: S7Stats = { reads: 0, writes: 0, refused: 0 }
  /** completed poll cycles */
  cycles = 0
  /** the PDU size the CPU agreed to; {@link MIN_PDU} until a handshake says otherwise */
  pdu = MIN_PDU
  readonly #toPlc: S7Point[]
  readonly #fromPlc: S7Point[]
  readonly #kernel = new S7Kernel()
  #polling = false

  constructor(readonly io: S7ClientIo) {
    this.#toPlc = io.points.filter((p) => p.dir === 'toPlc')
    this.#fromPlc = io.points.filter((p) => p.dir === 'fromPlc')
    this.#kernel.put(this.#toPlc.concat(this.#fromPlc))
    checked(this.#kernel.wasm.s7_bind(this.#toPlc.length))
  }

  nextRef(): number {
    return checked(this.#kernel.wasm.s7_reference())
  }

  drivenTags(): string[] {
    return this.#fromPlc.map((p) => p.tag)
  }

  /** A missing tag keeps the last value. NaN is reserved for an unreported slot. */
  writeSimTags(tags: Readonly<Record<string, TagValue>>): void {
    const values = this.#kernel.inputs(this.#toPlc.length)
    for (let i = 0; i < this.#toPlc.length; i++) {
      const v = tags[this.#toPlc[i]!.tag]
      if (v === undefined) continue
      const n = Number(v)
      values[i] = Number.isNaN(n) ? 0 : n
    }
  }

  plcTags(): Record<string, TagValue> {
    const values = this.#kernel.outputs(this.#fromPlc.length)
    const out: Record<string, TagValue> = {}
    for (let i = 0; i < this.#fromPlc.length; i++) {
      const p = this.#fromPlc[i]!
      out[p.tag] = p.type === 'BOOL' ? !!values[i] : values[i]!
    }
    return out
  }

  offTags(): Record<string, TagValue> {
    const out: Record<string, TagValue> = {}
    for (const p of this.#fromPlc) out[p.tag] = p.type === 'BOOL' ? false : 0
    return out
  }

  async handshake(transact: (pdu: Uint8Array) => Promise<Uint8Array>): Promise<void> {
    const ref = this.nextRef()
    this.pdu = readSetupAnswer(await transact(setupRequest(ref)), ref)
  }

  writeItems(): S7Item[] {
    checked(this.#kernel.wasm.s7_write_items())
    return this.#kernel.items(true)
  }

  /** A failed cycle never publishes a partial image. Transport errors
   * pass through so the host can distinguish them from CPU refusals. */
  async poll(transact: (pdu: Uint8Array) => Promise<Uint8Array>): Promise<void> {
    if (this.#polling) throw new S7Error('an S7 poll is already in progress')
    const k = this.#kernel
    this.#polling = true
    try {
      checked(k.wasm.s7_begin(this.pdu))
      for (;;) {
        const job = checked(k.wasm.s7_request())
        if (job === 0) break
        this.stats[job === 1 ? 'writes' : 'reads']++
        const response = await transact(k.output().slice())
        try {
          k.input(response)
          const status = k.wasm.s7_accept()
          if (status) throw failure(status, job === 1 ? 'write' : 'read', k.items())
        } catch (error) {
          this.stats.refused++
          throw error
        }
      }
      this.cycles++
    } finally {
      this.#polling = false
    }
  }
}
