// Synchronous FIPS 180-4 SHA-256 backed by Rust (engine/recording/src/sha256.rs).
// Callers need sync hashing inside document writes (collab/roomAssets.ts, parts/partAssets.ts).

import { replayModule } from './replayModule'

interface ShaExports {
  memory: { buffer: ArrayBuffer }
  sha256_input(size: number): number
  sha256_hash(): number
}

let dec: TextDecoder | undefined
let enc: TextEncoder | undefined

/** SHA-256 of `bytes`, as 64 lowercase hex digits */
export function sha256HexOfBytes(bytes: Uint8Array): string {
  const w = replayModule() as ShaExports
  const ptr = w.sha256_input(bytes.length)
  new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes)
  const outPtr = w.sha256_hash()
  return (dec ??= new TextDecoder()).decode(new Uint8Array(w.memory.buffer, outPtr, 64))
}

/** SHA-256 of `text` encoded as UTF-8, as 64 lowercase hex digits */
export function sha256Hex(text: string): string {
  return sha256HexOfBytes((enc ??= new TextEncoder()).encode(text))
}
