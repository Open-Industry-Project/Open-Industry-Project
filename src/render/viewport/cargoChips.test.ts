import { describe, expect, it } from 'vitest'
import { CHIP_MAX, ChipPool, PER_CUT, curlGeometry } from './cargoChips'

describe('ChipPool', () => {
  it('emits only as the bank allows, and ends chips by their life', () => {
    const p = new ChipPool(() => 0.5)
    expect(p.emit(0, 0, 0, 0.01)).toBe(0)
    p.step(0.05)
    expect(p.emit(0, 0, 0, 0.01)).toBe(PER_CUT)
    expect(p.count).toBe(PER_CUT)
    for (let i = 0; i < 80; i++) p.step(0.05)
    expect(p.count).toBe(0)
  })

  it('throws chips up, then gravity pulls them down', () => {
    const p = new ChipPool(() => 0.5)
    p.step(0.05)
    p.emit(0, 1, 0, 0.01)
    p.step(0.02)
    const up = p.matrices[13]!
    expect(up).toBeGreaterThan(1)
    for (let i = 0; i < 20; i++) p.step(0.02)
    expect(p.matrices[13]!).toBeLessThan(up)
  })

  it('lands on its floor and lies there', () => {
    const p = new ChipPool(() => 0)
    p.step(0.05)
    p.emit(0, 1, 0, 0.01, 0.97)
    for (let i = 0; i < 40; i++) p.step(0.02)
    expect(p.landed(0)).toBe(true)
    const y = p.matrices[13]!
    const x = p.matrices[12]!
    expect(y).toBeGreaterThanOrEqual(0.97)
    expect(y).toBeLessThan(0.971)
    p.step(0.1)
    expect(p.matrices[13]!).toBe(y)
    expect(p.matrices[12]!).toBe(x)
  })

  it("falls past the table and does not rest in mid-air when thrown far", () => {
    const p = new ChipPool(() => 0.99)
    p.step(0.05)
    p.emit(0, 1, 0, 0.01, 0.97)
    for (let i = 0; i < 40; i++) p.step(0.02)
    expect(p.landed(0)).toBe(false)
  })

  it('gives each tool its own rate, so a second mill does not starve the first', () => {
    const p = new ChipPool(() => 0.5)
    p.step(0.05)
    expect(p.emit(0, 0, 0, 0.01, -Infinity, 1)).toBe(PER_CUT)
    expect(p.emit(0, 0, 0, 0.01, -Infinity, 2)).toBe(PER_CUT)
    expect(p.emit(0, 0, 0, 0.01, -Infinity, 1)).toBe(1)
  })

  it('never holds more than the pool size', () => {
    const p = new ChipPool()
    for (let i = 0; i < 400; i++) {
      p.step(0.02)
      p.emit(0, 0, 0, 0.01)
    }
    expect(p.count).toBeLessThanOrEqual(CHIP_MAX)
  })

  it('clear drops every chip', () => {
    const p = new ChipPool()
    p.step(0.05)
    p.emit(0, 0, 0, 0.01)
    p.clear()
    expect(p.count).toBe(0)
  })
})

describe('curlGeometry', () => {
  it('is about a centimetre long, big enough to read from a metre away', () => {
    const g = curlGeometry()
    expect(g.boundingSphere!.radius).toBeGreaterThan(0.003)
    expect(g.boundingSphere!.radius).toBeLessThan(0.008)
  })
})
