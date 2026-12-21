import { recordingInstance } from './replayModule'

interface Writer {
  state_begin(): void
  state_token(token: number, value: number): number
  state_size(): number
  state_digest(seed: number): number
  memory: { readonly buffer: ArrayBuffer }
  state_bytes(length: number): number
  state_motion(hash: number): number
  state_chars(length: number): number
  state_string(key: boolean, first: boolean, last: boolean): number
  state_clear_bytes(): void
}

let writer: Writer | undefined

// Keep scratch growth independent of borrowed frame and timeline views.
function stateWriter() { return writer ??= recordingInstance() as Writer }

const RECORDING_LIMIT = 128 * 1024 * 1024
const BLOCK_BYTES = 64 * 1024
const TEXT_UNITS = 8192

export class RecordingTooLarge extends Error {
  constructor(limit = RECORDING_LIMIT) {
    const bound = limit === RECORDING_LIMIT ? '128 MiB' : limit + ' bytes'
    super('Recording exceeds ' + bound + '. Choose a shorter clip.')
  }
}

/** Keep the Wasm scratch space small. Copy only accepted blocks and join them
 * once the exact encoded size, including frame packets, fits the file. */
class HeaderBlocks {
  private readonly blocks: Uint8Array[] = []
  private copied = 0

  constructor(private readonly w: Writer, private readonly limit: number, private readonly frames: number) {
    this.check(0)
  }

  check(size: number) {
    if (size > this.limit - this.frames - this.copied) throw new RecordingTooLarge(this.limit)
  }

  accept(size: number) {
    this.check(size)
    if (size < BLOCK_BYTES) return
    this.blocks.push(view(this.w, size).slice())
    this.copied += size
    this.w.state_clear_bytes()
  }

  finish() {
    const tail = view(this.w, this.w.state_size())
    if (!this.blocks.length) return tail.slice()
    const bytes = new Uint8Array(this.copied + tail.length)
    let offset = 0
    for (const block of this.blocks) {
      bytes.set(block, offset)
      offset += block.length
    }
    bytes.set(tail, offset)
    return bytes
  }
}

function token(w: Writer, code: string, header?: HeaderBlocks, value = 0) {
  const size = w.state_token(code.charCodeAt(0), value)
  header?.accept(size)
}

function text(w: Writer, value: string, key: boolean, header?: HeaderBlocks) {
  // Each UTF-16 unit needs at least one byte. Check the exact escape and
  // UTF-8 lengths after encoding each small chunk.
  if (header) header.check(w.state_size() + value.length + 2 + Number(key))
  let start = 0
  do {
    let end = header ? Math.min(value.length, start + TEXT_UNITS) : value.length
    // Keep surrogate pairs together. Rust escapes unpaired surrogates.
    if (end < value.length && (value.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
    const ptr = w.state_chars(end - start)
    const chars = new Uint16Array(w.memory.buffer, ptr, end - start)
    for (let i = start; i < end; i++) chars[i - start] = value.charCodeAt(i)
    const size = w.state_string(key, start === 0, end === value.length)
    header?.accept(size)
    start = end
  } while (start < value.length)
}

// Checkpoint hashes follow JSON.stringify. A replayed PLC write carries the sign of zero.
type NumberToken = 'n' | 'r'

function field(w: Writer, value: unknown, numbers: NumberToken, header?: HeaderBlocks): void {
  if (typeof value === 'string') return text(w, value, false, header)
  if (typeof value === 'number') return token(w, numbers, header, value)
  if (typeof value === 'boolean') return token(w, value ? 't' : 'f', header)
  if (value == null) return token(w, '0', header)
  if (Array.isArray(value)) {
    token(w, '[', header)
    for (const item of value) field(w, item, numbers, header)
    token(w, ']', header)
  } else {
    token(w, '{', header)
    for (const key of Object.keys(value)) {
      const item = (value as Record<string, unknown>)[key]
      if (item === undefined) continue
      text(w, key, true, header)
      field(w, item, numbers, header)
    }
    token(w, '}', header)
  }
}

function encode(value: unknown, numbers: NumberToken = 'n') {
  const w = stateWriter()
  w.state_begin()
  field(w, value, numbers)
  return w
}

function view(w: Writer, length: number) {
  const ptr = w.state_bytes(length)
  return new Uint8Array(w.memory.buffer, ptr, length)
}

/** Borrow until the next hash or encode. Signed zero survives a REAL write. */
export function replayJsonView(value: unknown) {
  const w = encode(value, 'r')
  return view(w, w.state_size())
}

/** A worker may transfer or hold these bytes until its next turn. */
export function encodeWorldCommand(value: unknown) {
  return replayJsonView(value).slice()
}

export function recordingHeader(value: unknown, options: { frameBytes?: number; maxBytes?: number } = {}) {
  const { frameBytes = 0, maxBytes = RECORDING_LIMIT } = options
  if (!Number.isSafeInteger(frameBytes) || frameBytes < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw Error('Invalid recording byte budget')
  }
  const w = recordingInstance() as Writer
  const blocks = new HeaderBlocks(w, Math.min(RECORDING_LIMIT, maxBytes), frameBytes)
  field(w, value, 'r', blocks)
  token(w, '\n', blocks)
  return blocks.finish()
}

export function inputBytes(value: unknown) {
  return 256 + encode(value, 'r').state_size() * 2
}

const decoder = new TextDecoder()

export function componentSnapshot(value: unknown) {
  const w = encode(value)
  return decoder.decode(view(w, w.state_size()))
}

export const HASH_SEED = 0x811c9dc5

export function hashState(value: unknown, seed: number) {
  return encode(value).state_digest(seed)
}

export function hashBytes(bytes: Uint8Array, seed = HASH_SEED): number {
  const w = stateWriter()
  view(w, bytes.length).set(bytes)
  return w.state_digest(seed)
}

export function hashMotion(motion: Uint8Array, seed: number) {
  const w = stateWriter()
  view(w, motion.length).set(motion)
  return w.state_motion(seed)
}
