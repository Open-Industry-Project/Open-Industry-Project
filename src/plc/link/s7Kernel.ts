// The standalone Rust S7 kernel has no socket imports. Each poller and
// stream owns its state and reuses its transfer buffers.
import type { S7Area, S7Point, S7Type } from '../../core/io/s7Io'
import { base64ToBytes } from '../../core/parts/partAssets'
import { s7Bytes } from '../oipS7.generated'

/** Why the CPU refused a job, or answered with something that is not an answer to it. */
export class S7Error extends Error {
  constructor(
    message: string,
    /** the S7 header's error class and code (0x8104), or an item's return code, when the CPU gave one */
    readonly code?: number,
  ) {
    super(message)
    this.name = 'S7Error'
  }
}

/** A run of bytes to read, or a value to write: what one item carries. */
export interface S7Item {
  area: S7Area
  /** DB only: which data block */
  db?: number
  byte: number
  /** a single bit (write only): its value is bytes[0], 0 or 1 */
  bit?: number
  /** read: how many bytes; write: the bytes */
  length: number
  bytes?: Uint8Array
}

interface S7Module {
  memory: WebAssembly.Memory
  s7_input(size: number): number
  s7_rows(count: number): number
  s7_row_count(): number
  s7_output(): number
  s7_size(): number
  s7_max_items(): number
  s7_min_pdu(): number
  s7_requested_pdu(): number
  s7_max_read_bytes(pdu: number): number
  s7_connect(rack: number, slot: number): void
  s7_frame(): number
  s7_push(): number
  s7_setup(ref: number, pdu: number): void
  s7_setup_answer(ref: number): number
  s7_request_items(write: boolean, ref: number): number
  s7_answer_items(write: boolean, ref: number): number
  s7_runs(pdu: number): number
  s7_encode(kind: number, value: number): number
  s7_decode(kind: number, bit: number): number
  s7_value(): number
  s7_bind(inputs: number): number
  s7_inputs(): number
  s7_outputs(): number
  s7_reference(): number
  s7_write_items(): number
  s7_begin(pdu: number): number
  s7_request(): number
  s7_accept(): number
}

const AREA: readonly S7Area[] = ['I', 'Q', 'M', 'DB']
const KINDS: readonly S7Type[] = ['BOOL', 'BYTE', 'INT', 'DINT', 'REAL']
export const kindOf = (p: S7Point) => KINDS.indexOf(p.type)
const WORDS = 5
const NO_BIT = 8

function field(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new S7Error('invalid S7 address or length')
  return value
}

let module: WebAssembly.Module | undefined

export class S7Kernel {
  readonly wasm: S7Module
  #inputs?: Float64Array
  #outputs?: Float64Array

  constructor() {
    module ??= new WebAssembly.Module(base64ToBytes(s7Bytes)! as Uint8Array<ArrayBuffer>)
    this.wasm = new WebAssembly.Instance(module).exports as unknown as S7Module
  }

  private buffer(size: number): Uint8Array {
    const ptr = this.wasm.s7_input(field(size))
    if (!ptr) throw new S7Error('S7 packet exceeds the transfer limit')
    return new Uint8Array(this.wasm.memory.buffer, ptr, size)
  }

  input(bytes: Uint8Array): void {
    this.buffer(bytes.length).set(bytes)
  }

  /** Borrowed until the next call. Copy bytes retained by asynchronous I/O. */
  output(): Uint8Array {
    return new Uint8Array(this.wasm.memory.buffer, this.wasm.s7_output(), this.wasm.s7_size())
  }

  private rows(count: number): Uint32Array {
    const ptr = this.wasm.s7_rows(field(count))
    if (!ptr) throw new S7Error('S7 point table exceeds the binding limit')
    return new Uint32Array(this.wasm.memory.buffer, ptr, WORDS * count)
  }

  /** Transfer addresses in point order. After binding all reads and writes
   * use array offsets, so the kernel never needs the tag text. */
  put(points: readonly (S7Point | S7Item)[]): void {
    const rows = this.rows(points.length)
    let i = 0
    for (const p of points) {
      rows[i++] = AREA.indexOf(p.area)
      rows[i++] = field(p.db ?? 0)
      rows[i++] = field(p.byte)
      if (p.bit === NO_BIT) throw new S7Error('invalid S7 bit')
      rows[i++] = field(p.bit ?? NO_BIT)
      rows[i++] = 'length' in p ? field(p.length) : kindOf(p)
    }
  }

  putPayload(items: readonly S7Item[]): void {
    const bytes = this.buffer(items.reduce((n, it) => n + it.length, 0))
    let at = 0
    for (const it of items) {
      if (it.bytes) {
        if (it.bytes.length !== it.length) throw new S7Error('S7 write payload length does not match the item')
        bytes.set(it.bytes, at)
      } else bytes.fill(0, at, at + it.length)
      at += it.length
    }
  }

  items(payload = false): S7Item[] {
    const rows = this.rows(this.wasm.s7_row_count())
    const bytes = payload ? this.output() : undefined
    const items: S7Item[] = []
    let at = 0
    for (let i = 0; i < rows.length; i += WORDS) {
      const it: S7Item = { area: AREA[rows[i]!]!, byte: rows[i + 2]!, length: rows[i + 4]! }
      if (it.area === 'DB') it.db = rows[i + 1]!
      if (rows[i + 3] !== NO_BIT) it.bit = rows[i + 3]!
      if (bytes) it.bytes = bytes.slice(at, at + it.length)
      items.push(it)
      at += it.length
    }
    return items
  }

  // Memory growth during a batch can detach a view. Neither value vector
  // moves after binding, so reuse both views until the buffer changes.
  inputs(count: number): Float64Array {
    const buffer = this.wasm.memory.buffer
    if (this.#inputs?.buffer !== buffer) this.#inputs = new Float64Array(buffer, this.wasm.s7_inputs(), count)
    return this.#inputs
  }

  outputs(count: number): Float64Array {
    const buffer = this.wasm.memory.buffer
    if (this.#outputs?.buffer !== buffer) this.#outputs = new Float64Array(buffer, this.wasm.s7_outputs(), count)
    return this.#outputs
  }
}
