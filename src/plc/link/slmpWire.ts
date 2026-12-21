// The SLMP module owns the bound I/O plan and its packet buffers. A poller
// needs its own values and staging area. Synchronous helpers share one instance.
import { SLMP_DEVICES, slmpAddressName, slmpWords, type SlmpDevice, type SlmpPoint, type SlmpType } from '../../core/io/slmpIo'
import { base64ToBytes } from '../../core/parts/partAssets'
import { slmpBytes } from '../oipSlmp.generated'
import type { TagValue } from '../types'

export class SlmpError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message)
    this.name = 'SlmpError'
  }
}

export interface SlmpItem {
  device: SlmpDevice
  number: number
  bits: boolean
  points: number
  /** Only writes carry data. */
  bytes?: Uint8Array
}

export interface SlmpResponse {
  endCode: number
  data: Uint8Array
}

export const MAX_WORDS = 960
export const MAX_BITS = 1024

export function describeSlmpItem(it: SlmpItem): string {
  const name = (n: number): string => slmpAddressName({ device: it.device, number: n })
  return it.points === 1 ? name(it.number) : name(it.number) + '-' + name(it.number + it.points - 1)
}

interface Kernel extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  reserve(count: number): void
  add(device: number, number: number, type: number, write: number): number
  bind(): number
  values(): number
  begin(): void
  next(): number
  accept(len: number): number
  publish(): void
  device(): number
  number(): number
  points(): number
  input(): number
  output(): number
  capacity(): number
  output_capacity(): number
  request_head(): number
  response_head(): number
  error_code(): number
  message(): number
  message_len(): number
  raw(device: number, number: number, bits: number, count: number, write: number, len: number): number
  frame_size(len: number): number
  parse(len: number): number
  encode(type: number, n: number): number
  decode(type: number, low: number, high: number): number
  pack(len: number): number
  unpack(len: number, points: number): number
}

const TYPES = { BOOL: 0, INT: 1, DINT: 2, REAL: 3 }
const devices = new Map(Object.entries(SLMP_DEVICES).map(([name, { code }]) => [code, name as SlmpDevice]))
let compiled: WebAssembly.Module | undefined

// Reject values that the Wasm i32 conversion would silently wrap or truncate.
function uint(n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new SlmpError('an SLMP address or count must be an unsigned integer')
  return n
}

export function numeric(value: TagValue): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export class SlmpPort {
  readonly wasm: Kernel
  readonly values: Float64Array
  readonly input: Uint8Array
  readonly output: Uint8Array

  constructor(points: readonly SlmpPoint[] = [], write?: boolean) {
    compiled ??= new WebAssembly.Module(base64ToBytes(slmpBytes)!)
    this.wasm = new WebAssembly.Instance(compiled).exports as Kernel
    const w = this.wasm
    w.reserve(points.length)
    for (const p of points) {
      if (p.dir !== 'toPlc' && p.dir !== 'fromPlc') throw new SlmpError('invalid SLMP point direction')
      this.check(w.add(SLMP_DEVICES[p.device]?.code ?? 0, uint(p.number), TYPES[p.type] ?? -1, Number(write ?? p.dir === 'toPlc')))
    }
    this.check(w.bind())
    // Only binding can grow memory. The views stay valid across all cycles.
    const { buffer } = w.memory
    this.values = new Float64Array(buffer, w.values(), points.length)
    this.input = new Uint8Array(buffer, w.input(), w.capacity())
    this.output = new Uint8Array(buffer, w.output(), w.output_capacity())
  }

  check(result: number): number {
    if (result < 0) throw new SlmpError(this.message())
    return result
  }

  message(): string {
    const w = this.wasm
    return new TextDecoder().decode(new Uint8Array(w.memory.buffer, w.message(), w.message_len()))
  }

  load(bytes: Uint8Array): number {
    if (bytes.length > this.input.length) return this.input.length + 1
    this.input.set(bytes)
    return bytes.length
  }

  item(): SlmpItem {
    const w = this.wasm
    const device = devices.get(w.device())!
    return { device, number: w.number(), bits: SLMP_DEVICES[device].kind === 'bit', points: w.points() }
  }

  accept(frame: Uint8Array, write: boolean): void {
    const w = this.wasm
    if (w.accept(this.load(frame)) >= 0) return
    const code = w.error_code()
    const what = (write ? 'a write of ' : 'a read of ') + describeSlmpItem(this.item())
    if (code === 0) throw new SlmpError(what + ' failed: ' + this.message())
    const hex = '0x' + code.toString(16).toUpperCase().padStart(4, '0')
    throw new SlmpError('the CPU refused ' + what + ' (end code ' + hex + '): ' + this.message(), code)
  }

  items(): SlmpItem[] {
    const runs: SlmpItem[] = []
    this.wasm.begin()
    for (let size = this.wasm.next(); size; size = this.wasm.next()) {
      const item = this.item()
      if (size > 0) item.bytes = this.output.slice(this.wasm.request_head(), size)
      runs.push(item)
    }
    return runs
  }
}

let scratch: SlmpPort | undefined
export function codec(): SlmpPort {
  return scratch ??= new SlmpPort()
}

function request(item: SlmpItem, write: boolean): Uint8Array {
  const port = codec()
  const len = write && item.bytes ? port.load(item.bytes) : 0
  const size = port.wasm.raw(SLMP_DEVICES[item.device]?.code ?? 0, uint(item.number), Number(item.bits), uint(item.points), Number(write), len)
  return port.output.slice(0, port.check(size))
}

export function buildBatchRead(item: SlmpItem): Uint8Array {
  return request(item, false)
}

export function buildBatchWrite(item: SlmpItem): Uint8Array {
  return request(item, true)
}

export function responseFrameSize(buf: Uint8Array): number {
  const port = codec()
  return Math.max(0, port.wasm.frame_size(port.load(buf.subarray(0, port.wasm.response_head()))))
}

export function parseResponse(frame: Uint8Array): SlmpResponse {
  const port = codec()
  const endCode = port.check(port.wasm.parse(port.load(frame)))
  return { endCode, data: frame.slice(port.wasm.response_head()) }
}

export function packBits(values: readonly boolean[]): Uint8Array {
  const port = codec()
  const packed = new Uint8Array(Math.ceil(values.length / 2))
  for (let at = 0; at < values.length; at += MAX_BITS) {
    const n = Math.min(MAX_BITS, values.length - at)
    for (let i = 0; i < n; i++) port.input[i] = Number(values[at + i])
    packed.set(port.output.subarray(0, port.check(port.wasm.pack(n))), at / 2)
  }
  return packed
}

export function unpackBits(bytes: Uint8Array, count: number): boolean[] {
  const port = codec()
  const out: boolean[] = []
  uint(count)
  if (bytes.length !== Math.ceil(count / 2)) throw new SlmpError('the packed SLMP bits have the wrong byte count')
  for (let at = 0; at < count; at += MAX_BITS) {
    const n = Math.min(MAX_BITS, count - at)
    const len = port.load(bytes.subarray(at / 2, (at + MAX_BITS) / 2))
    port.check(port.wasm.unpack(len, n))
    for (let i = 0; i < n; i++) out.push(port.output[i] !== 0)
  }
  return out
}

export function encodeSlmpWords(type: SlmpType, v: TagValue): number[] {
  const pair = codec().wasm.encode(TYPES[type], numeric(v))
  return slmpWords({ type }) === 1 ? [pair & 0xffff] : [pair & 0xffff, pair >>> 16]
}

export function decodeSlmpWords(type: SlmpType, lo: number, hi: number): boolean | number {
  const n = codec().wasm.decode(TYPES[type], lo, hi)
  return type === 'BOOL' ? n !== 0 : n
}

export function readRuns(points: readonly SlmpPoint[]): SlmpItem[] {
  return new SlmpPort(points, false).items()
}

export function writeRuns(points: readonly { point: SlmpPoint; value: TagValue }[]): SlmpItem[] {
  const port = new SlmpPort(points.map(p => p.point), true)
  for (let i = 0; i < points.length; i++) port.values[i] = numeric(points[i]!.value)
  return port.items()
}
