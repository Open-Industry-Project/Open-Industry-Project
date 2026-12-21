// The Modbus module owns fixed buffers. A server needs its own process
// image. Clients share a scratch instance between synchronous calls.
import { base64ToBytes } from '../../core/parts/partAssets'
import { modbusBytes } from '../oipModbus.generated'

const SPACE = 0x10000
const WINDOW = 4096
const MAX_FRAME = 260
export const MAX_WRITE_REGISTERS = 123
export const MAX_READ_REGISTERS = 125
const REPLY_SIZE = 0x1ff

interface Kernel extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  modbus_base(): number
  modbus_exchange(offset: number, length: number, mode: 0 | 1 | 2): number
  modbus_frame(tid: number, unit: number, length: number): number
  modbus_request(write: number, address: number, count: number, replyLength: number): number
}

let compiled: WebAssembly.Module | undefined

/** Matches Buffers in engine/modbus/src/wasm.rs. The module never grows
 * memory or calls back into the host. Keep only detached packets across I/O. */
export class ModbusPort {
  readonly wasm: Kernel
  readonly coils: Uint8Array<ArrayBuffer>
  readonly discreteInputs: Uint8Array<ArrayBuffer>
  readonly holdingRegisters: Uint16Array<ArrayBuffer>
  readonly inputRegisters: Uint16Array<ArrayBuffer>
  readonly revision: Uint32Array
  readonly input: Uint8Array
  readonly reply: Uint8Array
  readonly words: Uint16Array

  constructor() {
    compiled ??= new WebAssembly.Module(base64ToBytes(modbusBytes)!)
    this.wasm = new WebAssembly.Instance(compiled).exports as Kernel
    const { buffer } = this.wasm.memory
    const start = this.wasm.modbus_base()
    this.coils = new Uint8Array(buffer, start, SPACE)
    this.discreteInputs = new Uint8Array(buffer, start + SPACE, SPACE)
    this.holdingRegisters = new Uint16Array(buffer, start + 2 * SPACE, SPACE)
    this.inputRegisters = new Uint16Array(buffer, start + 4 * SPACE, SPACE)
    this.revision = new Uint32Array(buffer, start + 6 * SPACE, 1)
    const scratch = this.revision.byteOffset + this.revision.byteLength
    this.input = new Uint8Array(buffer, scratch, WINDOW)
    this.reply = new Uint8Array(buffer, scratch + WINDOW, MAX_FRAME)
    this.words = new Uint16Array(buffer, scratch + WINDOW + MAX_FRAME, MAX_READ_REGISTERS)
  }

  /** An oversized PDU stays longer than the largest valid one (253 bytes). */
  load(pdu: Uint8Array): number {
    const packet = pdu.length > MAX_FRAME ? pdu.subarray(0, MAX_FRAME) : pdu
    this.input.set(packet)
    return packet.length
  }

  packet(result: number): Uint8Array {
    return this.reply.slice(0, result & REPLY_SIZE)
  }
}

/** Mode 1 serves requests, mode 2 receives answers. Rust checks the
 * header and reports consumed bytes, metadata and the response size. */
export abstract class ModbusFrames<T> {
  readonly #tail = new Uint8Array(MAX_FRAME)
  #pending = 0
  /** A framing error closes this connection. */
  error: string | null = null

  protected constructor(protected readonly io: ModbusPort, private readonly mode: 1 | 2) {}

  protected abstract accept(bytes: Uint8Array, result: number): T

  /** Process arbitrarily split or joined requests in fixed-size windows. */
  push(chunk: Uint8Array): T[] {
    const out: T[] = []
    if (this.error || !chunk.length) return out
    const io = this.io
    let size = this.#pending
    if (size) io.input.set(this.#tail.subarray(0, size))
    for (let at = 0; at < chunk.length;) {
      const n = Math.min(chunk.length - at, WINDOW - size)
      io.input.set(n === chunk.length ? chunk : chunk.subarray(at, at + n), size)
      at += n
      size += n
      let pos = 0
      while (pos < size) {
        const result = io.wasm.modbus_exchange(pos, size - pos, this.mode)
        if (result < 0) {
          this.error = `a frame declared ${-1 - result} bytes after its header, outside Modbus TCP's 2-254`
          return out
        }
        if (!result) break
        if (result & REPLY_SIZE) out.push(this.accept(io.packet(result), result))
        pos += result >>> 18
      }
      size -= pos
      if (size) {
        if (at < chunk.length) io.input.copyWithin(0, pos, pos + size)
        else this.#tail.set(io.input.subarray(pos, pos + size))
      }
    }
    this.#pending = size
    return out
  }
}
