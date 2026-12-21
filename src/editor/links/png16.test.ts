import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { encodePng16 } from './png16'

// A depth camera's picture as a 16-bit greyscale PNG (png16.ts): header fields and big-endian pixel round-trip.

describe('a 16-bit PNG', () => {
  it('holds each value big-endian, a row at a time', () => {
    const values = new Uint16Array([0, 1, 0xffff, 1234, 40000, 7])
    const png = encodePng16(values, 3, 2)
    const v = new DataView(png.buffer, png.byteOffset)
    expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG')
    expect([v.getUint32(16), v.getUint32(20), png[24], png[25]]).toEqual([3, 2, 16, 0])
    const idatLength = v.getUint32(33)
    const rows = inflateSync(png.subarray(41, 41 + idatLength))
    const back: number[] = []
    for (let y = 0; y < 2; y++) {
      expect(rows[y * 7]).toBe(0)
      for (let x = 0; x < 3; x++) back.push(rows.readUInt16BE(y * 7 + 1 + x * 2))
    }
    expect(back).toEqual([...values])
    const iendAt = 41 + idatLength + 4
    expect([...png.subarray(iendAt + 4, iendAt + 8)].map((c) => String.fromCharCode(c)).join('')).toBe('IEND')
  })
})
