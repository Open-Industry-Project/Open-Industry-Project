// Binary half of a GLB writer; container packing runs in Rust (engine/model-import/src/glb_pack.rs).

import { rustPackGlb } from './geometry/modelImportKernel'

export const ARRAY_BUFFER = 34962
export const ELEMENT_ARRAY_BUFFER = 34963
export const FLOAT = 5126
export const UNSIGNED_SHORT = 5123
export const UNSIGNED_INT = 5125

/** The one binary buffer of a GLB, and its bufferViews. */
export class GlbBin {
  readonly chunks: Uint8Array[] = []
  readonly bufferViews: object[] = []
  length = 0

  /** Append `bytes` as a new bufferView and return its index. `target` is left out for image data. */
  push(bytes: Uint8Array, target?: number): number {
    // every view starts 4-byte aligned (glTF requires it for FLOAT and UNSIGNED_INT data)
    const pad = (4 - (this.length % 4)) % 4
    if (pad) {
      this.chunks.push(new Uint8Array(pad))
      this.length += pad
    }
    this.bufferViews.push({ buffer: 0, byteOffset: this.length, byteLength: bytes.length, ...(target ? { target } : {}) })
    this.chunks.push(bytes)
    this.length += bytes.length
    return this.bufferViews.length - 1
  }
}

/** The bytes of a typed array, as a view (no copy). */
export const bytesOf = (a: ArrayBufferView): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength)

/** Wrap `gltf` (without bufferViews / buffers, which `bin` supplies) and `bin` into a GLB. */
export function packGlb(gltf: object, bin: GlbBin): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ ...gltf, bufferViews: bin.bufferViews, buffers: [{ byteLength: bin.length }] }))
  const rawBin = new Uint8Array(bin.length)
  let at = 0
  for (const c of bin.chunks) {
    rawBin.set(c, at)
    at += c.length
  }
  return rustPackGlb(json, rawBin)
}
