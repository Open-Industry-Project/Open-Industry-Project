// Encodes a 16-bit greyscale PNG (millimetres per pixel) for depth cameras on the live link.
// Loaded lazily by liveCameras.ts so fflate stays out of the eager startup bundle.

import { zlibSync } from 'fflate'

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function writeChunk(out: Uint8Array, view: DataView, at: number, type: string, data: Uint8Array): number {
  view.setUint32(at, data.length)
  for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i)
  out.set(data, at + 8)
  view.setUint32(at + 8 + data.length, crc32(out.subarray(at + 4, at + 8 + data.length)))
  return at + 12 + data.length
}

/** Encode `values` (row-major top to bottom, `width * height`) as a 16-bit big-endian greyscale PNG. */
export function encodePng16(values: Uint16Array, width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13)
  const hv = new DataView(ihdr.buffer)
  hv.setUint32(0, width)
  hv.setUint32(4, height)
  ihdr[8] = 16 // bit depth
  ihdr[9] = 0 // greyscale

  // Each scanline starts with filter type 0 (None), followed by big-endian uint16 pixels.
  const stride = 1 + width * 2
  const rows = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    let dst = y * stride + 1
    const src = y * width
    for (let x = 0; x < width; x++) {
      const v = values[src + x]!
      rows[dst++] = v >>> 8
      rows[dst++] = v & 0xff
    }
  }

  // Fast deflate keeps high-fps noisy depth streams well below frame time while compressing flat regions.
  const idat = zlibSync(rows, { level: 1 })
  const iend = new Uint8Array(0)
  const out = new Uint8Array(SIGNATURE.length + 12 + ihdr.length + 12 + idat.length + 12)
  const view = new DataView(out.buffer)
  out.set(SIGNATURE, 0)
  let at = SIGNATURE.length
  at = writeChunk(out, view, at, 'IHDR', ihdr)
  at = writeChunk(out, view, at, 'IDAT', idat)
  writeChunk(out, view, at, 'IEND', iend)
  return out
}
