import { describe, expect, it } from 'vitest'
import { unpackDepth } from './cameraDepth'

// A depth camera's packed pixels (cameraDepth.ts) back to millimetres.

const flat = (width: number) => ({ stride: width * 4, flipY: false })
const px = (mm: number, a = 255): number[] => [(mm >> 16) & 255, (mm >> 8) & 255, mm & 255, a]

describe('depth unpacking', () => {
  it('reads millimetres, and no return where nothing was drawn or beyond reach', () => {
    const rgba = new Uint8Array([...px(1500), ...px(0, 0), ...px(51000), ...px(70000), ...px(1)])
    expect([...unpackDepth(rgba, flat(5), { width: 5, height: 1, far: 50, noise: 0 })]).toEqual([1500, 0, 0, 0, 1])
    expect([...unpackDepth(rgba, flat(5), { width: 5, height: 1, far: 100, noise: 0 })]).toEqual([1500, 0, 51000, 0, 1])
  })

  it('takes rows bottom first, and padded rows', () => {
    // two rows of one pixel, each padded to 8 bytes
    const raw = new Uint8Array([...px(1000), 9, 9, 9, 9, ...px(2000), 9, 9, 9, 9])
    expect([...unpackDepth(raw, { stride: 8, flipY: false }, { width: 1, height: 2, far: 50, noise: 0 })]).toEqual([1000, 2000])
    expect([...unpackDepth(raw, { stride: 8, flipY: true }, { width: 1, height: 2, far: 50, noise: 0 })]).toEqual([2000, 1000])
  })

  it('spreads a distance by its noise', () => {
    const rgba = new Uint8Array(Array.from({ length: 2000 }, () => px(2000)).flat())
    const mm = [...unpackDepth(rgba, flat(2000), { width: 2000, height: 1, far: 50, noise: 0.01 })]
    const mean = mm.reduce((a, b) => a + b, 0) / mm.length
    const sd = Math.sqrt(mm.reduce((a, b) => a + (b - mean) ** 2, 0) / mm.length)
    expect(Math.abs(mean - 2000)).toBeLessThan(3)
    expect(sd).toBeGreaterThan(15)
    expect(sd).toBeLessThan(25)
  })
})
