import type { BoxFrame } from '../frame'
import { replayModule } from '../replayModule'

interface Codec {
  memory: { buffer: ArrayBuffer }
  codec_rows(count: number): number
  codec_input(size: number): number
  codec_decode(): number
  codec_encode(snapshot: boolean): number
  codec_output(): number
  codec_size(): number
}

// codec.rs Row holds the id, five words for the quantised pose and seven floats.
const WORDS = 13
const PACKED = 5
const XYZ = 6
const QUAT = 9

interface Encoded {
  id: number
  packed: Int32Array
}

interface Decoded {
  pos: Int32Array
  quat: Float32Array
}

/** An impossible largest-component index forces even an identity pose onto the wire. */
export function initialPose(): Int32Array {
  return Int32Array.of(0, 0, 0, -1, 0)
}

/** The caller fills the batch during its metadata pass and copies the bytes before the next batch. */
export class PoseBatch {
  private readonly wasm = replayModule() as Codec
  private readonly address: number
  private readonly words: Uint32Array
  private readonly values: Float32Array
  private offset = 0

  constructor(count: number) {
    this.address = this.wasm.codec_rows(count)
    this.words = new Uint32Array(this.wasm.memory.buffer, this.address, count * WORDS)
    this.values = new Float32Array(this.words.buffer, this.address, count * WORDS)
  }

  push(body: Encoded, frame?: BoxFrame, i = 0): void {
    const o = this.offset
    this.words[o] = body.id
    this.words.set(body.packed, o + 1)
    if (frame) {
      for (let k = 0; k < 3; k++) this.values[o + XYZ + k] = frame.positions[3 * i + k]!
      for (let k = 0; k < 4; k++) this.values[o + QUAT + k] = frame.quats[4 * i + k]!
    }
    this.offset += WORDS
  }

  write(w: { varint(n: number): void; raw(data: Uint8Array): void }, bodies: ReadonlyMap<number, Encoded>, snapshot: boolean): void {
    const count = this.wasm.codec_encode(snapshot)
    // Encoding can grow Wasm memory. Only the transmitted rows update the mirror.
    const buffer = this.wasm.memory.buffer
    if (!snapshot && count) {
      const rows = new Uint32Array(buffer, this.address, count * WORDS)
      for (let o = 0; o < rows.length; o += WORDS) {
        const { packed } = bodies.get(rows[o]!)!
        for (let k = 0; k < PACKED; k++) packed[k] = rows[o + 1 + k]!
      }
    }
    w.varint(count)
    w.raw(new Uint8Array(buffer, this.wasm.codec_output(), this.wasm.codec_size()))
  }
}

/** Decode only the pose block. The JSON and optional vertex payload follow immediately. */
export function readPoses(bytes: Uint8Array, offset: number, count: number, bodies: ReadonlyMap<number, Decoded>): number {
  if (!count) return 0
  // Four one-to-five byte integers and seven rotation bytes per body.
  const available = bytes.length - offset
  if (count * 11 > available) throw Error('live frame: message ends early')
  if (count > bodies.size) throw Error('live frame: invalid pose count')
  const length = Math.min(available, count * 27)
  const payload = bytes.subarray(offset, offset + length)
  const wasm = replayModule() as Codec
  const address = wasm.codec_rows(count)
  const input = wasm.codec_input(length)
  new Uint8Array(wasm.memory.buffer, input, length).set(payload)
  const consumed = wasm.codec_decode()
  const words = new Uint32Array(wasm.memory.buffer, address, count * WORDS)
  if (consumed === -1) throw Error('live frame: message ends early')
  if (consumed === -2) throw Error('live frame: invalid pose integer')
  if (consumed < 0) throw Error('live frame: invalid quaternion index')
  const values = new Float32Array(words.buffer, words.byteOffset, count * WORDS)
  for (let o = 0; o < words.length; o += WORDS) {
    const id = words[o]!
    const b = bodies.get(id)
    if (!b) throw Error(`live frame: pose for unknown body ${id}`)
    for (let k = 0; k < 3; k++) b.pos[k] = b.pos[k]! + words[o + 1 + k]!
    for (let k = 0; k < 4; k++) b.quat[k] = values[o + QUAT + k]!
  }
  return consumed
}
