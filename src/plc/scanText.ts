import { base64ToBytes } from '../core/parts/partAssets'
import { plcTextBytes } from './oipPlcText.generated'

interface ScanText {
  memory: WebAssembly.Memory
  format_real(value: number): number
  format_time(value: number, chunk: number): number
  source(bytes: number): number
  parse_time(kind: number, capacity: number): bigint
  compose_time(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number, kind: number): bigint
  error(): number
  error_size(): number
}

// The conversion module owns no controller state. Its memory can grow
// independently of the world and the PLC arena borrowed for the scan.
let api: ScanText | undefined
function text() {
  if (!api) {
    const module = new WebAssembly.Module(base64ToBytes(plcTextBytes)! as Uint8Array<ArrayBuffer>)
    api = new WebAssembly.Instance(module).exports as unknown as ScanText
  }
  return api
}

// Wasm consumes all four results before calling the next import.
let words: BigInt64Array | undefined
function packed(at: number) {
  const buffer = api!.memory.buffer
  if (words?.buffer !== buffer || words.byteOffset !== at) words = new BigInt64Array(buffer, at, 4)
  return words
}

function formatReal(value: number) { return packed(text().format_real(value)) }
function formatTime(value: number, chunk: number) { return packed(text().format_time(value, chunk)) }

function composeTime(year: number, month: number, day: number, hour: number, minute: number, second: number, ms: number, kind: number) {
  const wasm = text()
  const bits = wasm.compose_time(year, month, day, hour, minute, second, ms, kind)
  if (bits !== -1n) return bits
  const message = new Uint8Array(wasm.memory.buffer, wasm.error(), wasm.error_size())
  throw Error(new TextDecoder().decode(message))
}

let scratch: Uint8Array | undefined
export function scanText(memory: WebAssembly.Memory) {
  let arena: Uint8Array | undefined
  function parseTime(kind: number, address: number, capacity: number) {
    const buffer = memory.buffer
    if (address < 0 || address + 2 > buffer.byteLength || capacity < 0 || capacity > 65535) return 0n
    if (arena?.buffer !== buffer) arena = new Uint8Array(buffer)
    const length = arena[address]! | arena[address + 1]! << 8
    const bytes = 2 + 2 * length
    if (length > capacity || address + bytes > arena.length) return 0n
    const wasm = text()
    const at = wasm.source(bytes)
    if (!at) throw Error('Invalid PLC conversion buffer size')
    if (scratch?.buffer !== wasm.memory.buffer) scratch = new Uint8Array(wasm.memory.buffer)
    for (let i = 0; i < bytes; i++) scratch[at + i] = arena[address + i]!
    return wasm.parse_time(kind, capacity)
  }
  return { formatReal, formatTime, composeTime, parseTime }
}
