// A 16-bit greyscale PNG: what a depth camera's picture is sent as (liveCameras.ts), millimetres a pixel, the file
// OpenCV reads back with IMREAD_UNANYDEPTH and depth tools take as is. A canvas encodes 8 bits a channel only.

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

function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + data.length)
  const v = new DataView(out.buffer)
  v.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** `values` (rows top to bottom, `width` a row) as a 16-bit greyscale PNG. */
export async function encodePng16(values: Uint16Array, width: number, height: number): Promise<Uint8Array> {
  const header = new Uint8Array(13)
  const hv = new DataView(header.buffer)
  hv.setUint32(0, width)
  hv.setUint32(4, height)
  header[8] = 16 // bits a sample
  header[9] = 0 // greyscale
  // each row: filter type 0 (none), then its samples big-endian
  const rows = new Uint8Array(height * (1 + width * 2))
  const rv = new DataView(rows.buffer)
  for (let y = 0; y < height; y++) {
    const o = y * (1 + width * 2) + 1
    for (let x = 0; x < width; x++) rv.setUint16(o + x * 2, values[y * width + x]!)
  }
  // 'deflate' is the zlib stream PNG wants
  const packed = new Uint8Array(await new Response(new Blob([rows]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', packed), chunk('IEND', new Uint8Array(0))]
  return new Uint8Array(await new Blob(parts).arrayBuffer())
}
