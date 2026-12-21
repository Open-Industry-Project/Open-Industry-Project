// Each poll writes the holding registers and reads the input registers in
// address order. Rust builds the requests and checks their replies. The
// transport supplies one transaction at a time and owns its deadline.
import type { ClientIoPoint, ModbusClientIo } from '../../core/io/externalIo'
import type { TagValue } from '../types'
import { readRegisterValue, truthy, writeRegisterValue, type ModbusStats } from './modbusIo'
import { MAX_READ_REGISTERS, MAX_WRITE_REGISTERS, ModbusFrames, ModbusPort } from './modbusWire'

export { MAX_READ_REGISTERS, MAX_WRITE_REGISTERS }

/** A request the PLC answered with an exception, or with something that is not an answer to it. */
export class ModbusClientError extends Error {
  constructor(
    message: string,
    /** the exception code, when the server raised one */
    readonly code?: number,
  ) {
    super(message)
    this.name = 'ModbusClientError'
  }
}

let scratch: ModbusPort | undefined
const client = (): ModbusPort => scratch ??= new ModbusPort()
const invalidBlock = () => new ModbusClientError('invalid Modbus register address or count')

function request(address: number, count: number, values?: ArrayLike<number>, offset = 0): Uint8Array {
  // Reject non-integers and avoid wrapping a JS number at the Wasm boundary.
  if (!Number.isInteger(address) || address < 0 || address > 65535 || !Number.isInteger(count) || count < 1 || count > MAX_READ_REGISTERS) {
    throw invalidBlock()
  }
  const io = client()
  if (values) for (let i = 0; i < count; i++) io.words[i] = values[offset + i]!
  const n = io.wasm.modbus_request(values ? 1 : 0, address, count, -1)
  if (n < 0) throw invalidBlock()
  return io.reply.slice(0, n)
}

/** An FC16 request to write holding registers. */
export function writeRegistersPdu(address: number, values: ArrayLike<number>): Uint8Array {
  return request(address, values.length, values)
}

/** An FC4 request to read input registers. */
export function readInputRegistersPdu(address: number, count: number): Uint8Array {
  return request(address, count)
}

function replyError(write: boolean, address: number, count: number, status: number, io: ModbusPort): ModbusClientError {
  const range = `${address}-${address + count - 1}`
  const what = write ? `a write of holding registers ${range}` : `a read of input registers ${range}`
  if (status === -1) return invalidBlock()
  if (status === -2) return new ModbusClientError(`the PLC acknowledged ${what} with the wrong address or count`)
  const detail = status & 0xff
  switch (status & 0xff00) {
    case 0x200:
      return new ModbusClientError(`the PLC answered a read of ${count} input registers with ${detail} bytes`)
    case 0x300: {
      const reason = String.fromCharCode(...io.reply.subarray(0, status >>> 16))
      return new ModbusClientError(`the PLC refused ${what}: exception ${detail} (${reason})`, detail)
    }
    default:
      return new ModbusClientError(`the PLC answered ${what} with function code ${status === -3 ? 'none' : detail}`)
  }
}

function span(points: readonly ClientIoPoint[]): { first: number; count: number } | null {
  if (points.length === 0) return null
  let first = 65535, end = 0
  for (const { register, words } of points) {
    if (!Number.isInteger(register) || register < 0 || register + words > 65536 || (words !== 1 && words !== 2)) throw invalidBlock()
    first = Math.min(first, register)
    end = Math.max(end, register + words)
  }
  return { first, count: end - first }
}

type Transact = (pdu: Uint8Array) => Promise<Uint8Array>

/**
 * The table applied to a pair of register blocks: scene tags in, PLC-written tags out, with the same
 * surface as the server's ModbusServerIo so a loop can drive either. `poll` moves the blocks.
 */
export class ModbusPoller {
  readonly stats: ModbusStats = { requests: {}, exceptions: 0 }
  /** completed poll cycles */
  cycles = 0
  readonly #toPlc: ClientIoPoint[]
  readonly #fromPlc: ClientIoPoint[]
  readonly #write: { first: number; count: number } | null
  readonly #read: { first: number; count: number } | null
  /** the holding registers as this client last set them, indexed from the block's first register */
  readonly #holding: Uint16Array
  readonly #snapshot?: Uint16Array
  #sending?: Uint16Array
  #input: Uint16Array
  #receiving: Uint16Array
  #active = false

  constructor(readonly io: ModbusClientIo) {
    this.#toPlc = io.points.filter((p) => p.area === 'holdingRegister')
    this.#fromPlc = io.points.filter((p) => p.area === 'inputRegister')
    this.#write = span(this.#toPlc)
    this.#read = span(this.#fromPlc)
    this.#holding = new Uint16Array(this.#write?.count ?? 0)
    if (this.#holding.length > MAX_WRITE_REGISTERS) this.#snapshot = new Uint16Array(this.#holding.length)
    this.#input = new Uint16Array(this.#read?.count ?? 0)
    this.#receiving = new Uint16Array(this.#input.length)
  }

  /** The register blocks one cycle moves: what a server device's areas must be large enough to hold. */
  get blocks(): { holding: { first: number; count: number } | null; input: { first: number; count: number } | null } {
    return { holding: this.#write, input: this.#read }
  }

  /** The tags the PLC drives, for the scene to stop driving them itself. */
  drivenTags(): string[] {
    return [...new Set(this.#fromPlc.map((p) => p.tag))]
  }

  /**
   * Latch what the scene reports into the holding block, to go out on the next poll. A tag missing from
   * `tags` keeps its last value, as on the server side; a bit changes only its own bit of the register.
   */
  writeSimTags(tags: Readonly<Record<string, TagValue>>): void {
    // Capture the original words once if the scene changes during a split
    // write. Single requests already own all their bytes before awaiting I/O.
    if (this.#sending === this.#holding && this.#snapshot) {
      this.#snapshot.set(this.#holding)
      this.#sending = this.#snapshot
    }
    const base = this.#write?.first ?? 0
    for (const p of this.#toPlc) {
      const v = tags[p.tag]
      if (v === undefined) continue
      const at = p.register - base
      if (p.bit !== undefined) {
        const mask = 1 << p.bit
        this.#holding[at] = truthy(v) ? this.#holding[at]! | mask : this.#holding[at]! & ~mask
      } else {
        writeRegisterValue(this.#holding, at, p.type, v)
      }
    }
  }

  /** What the PLC last wrote, as scene tags. Before the first poll every point reads false / 0. */
  plcTags(): Record<string, TagValue> {
    const base = this.#read?.first ?? 0
    const out: Record<string, TagValue> = {}
    for (const p of this.#fromPlc) {
      const at = p.register - base
      out[p.tag] = p.bit !== undefined ? ((this.#input[at]! >> p.bit) & 1) === 1 : readRegisterValue(this.#input, at, p.type)
    }
    return out
  }

  /** Every tag the PLC drives, at the value it holds when nothing drives it, as the server's offTags. */
  offTags(): Record<string, TagValue> {
    const out: Record<string, TagValue> = {}
    for (const p of this.#fromPlc) out[p.tag] = p.bit !== undefined ? false : 0
    return out
  }

  async #block(transact: Transact, address: number, off: number, count: number, values?: Uint16Array): Promise<void> {
    const pdu = request(address, count, values, off)
    const fc = pdu[0]!
    this.stats.requests[fc] = (this.stats.requests[fc] ?? 0) + 1
    const answer = await transact(pdu)
    const io = client()
    const status = io.wasm.modbus_request(values ? 1 : 0, address, count, io.load(answer))
    if (status !== 0) {
      this.stats.exceptions++
      throw replyError(!!values, address, count, status, io)
    }
    if (!values) this.#receiving.set(io.words.subarray(0, count), off)
  }

  /** Publish the new input image only after every reply in this cycle succeeds. */
  async poll(transact: Transact): Promise<void> {
    if (this.#active) throw new ModbusClientError('a Modbus poll is already in progress')
    this.#active = true
    try {
      if (this.#write) {
        this.#sending = this.#holding
        for (let off = 0; off < this.#write.count; off += MAX_WRITE_REGISTERS) {
          const n = Math.min(MAX_WRITE_REGISTERS, this.#write.count - off)
          await this.#block(transact, this.#write.first + off, off, n, this.#sending)
        }
        this.#sending = undefined
      }
      if (this.#read) {
        for (let off = 0; off < this.#read.count; off += MAX_READ_REGISTERS) {
          const n = Math.min(MAX_READ_REGISTERS, this.#read.count - off)
          await this.#block(transact, this.#read.first + off, off, n)
        }
        const prior = this.#input
        this.#input = this.#receiving
        this.#receiving = prior
      }
      this.cycles++
    } finally {
      this.#active = false
      this.#sending = undefined
    }
  }
}

/** Answers retain their transaction id so the socket can discard a late reply. */
export class ModbusClientStream extends ModbusFrames<{ tid: number; pdu: Uint8Array }> {
  #tid = 0

  constructor(readonly unitId = 1) {
    super(client(), 2)
  }

  frame(pdu: Uint8Array): { tid: number; bytes: Uint8Array } {
    const tid = (this.#tid + 1) & 0xffff
    const size = this.io.wasm.modbus_frame(tid, this.unitId, this.io.load(pdu))
    if (!size) throw new ModbusClientError('a Modbus request must contain 1-253 bytes')
    this.#tid = tid
    return { tid, bytes: this.io.reply.slice(0, size) }
  }

  protected accept(pdu: Uint8Array): { tid: number; pdu: Uint8Array } {
    return { tid: this.io.words[0]!, pdu }
  }
}
