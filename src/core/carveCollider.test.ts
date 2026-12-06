import { describe, expect, it } from 'vitest'
import { CarveField, CUT_STRIDE, emptyCarveRect } from './carve'
import type { CarveStock } from './carve'
import type { CargoPiece } from './cargoBody'
import { CARVE_COLLIDER_MAX_BOXES, carveColliderBoxes } from './carveCollider'

type Box = Extract<CargoPiece, { shape: 'box' }>
const boxes = (p: CargoPiece[]): Box[] => p as Box[]

/** a 110 x 110 x 11 mm blank in 1 mm cells, about its centre, like the gear wheel's */
const STOCK: CarveStock = { min: [-0.055, -0.0055, -0.055], max: [0.055, 0.0055, 0.055], cell: 0.001 }

function field(segs: number[] = []): CarveField {
  const f = new CarveField(STOCK)
  f.stampLog(segs, 0, segs.length / CUT_STRIDE, emptyCarveRect())
  return f
}

/** a circle of radius `r` traced by a tool of radius `tool` at height `y` (body-local), as plunges round it */
function ring(r: number, tool: number, y: number, n = 180): number[] {
  const s: number[] = []
  for (let j = 0; j < n; j++) {
    const a = (j / n) * Math.PI * 2, b = ((j + 1) / n) * Math.PI * 2
    s.push(r * Math.cos(a), y, r * Math.sin(a), r * Math.cos(b), y, r * Math.sin(b), tool)
  }
  return s
}

/** a disc of radius 49.5 mm with a 6 mm bore: everything outside it and the bore cut through, as a gear's job does */
function disc(): number[] {
  const s = ring(0.003, 0.003, -0.01, 24)
  for (let r = 0.0525; r < 0.08; r += 0.005) s.push(...ring(r, 0.003, -0.01))
  return s
}

function bounds(p: Box[]): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (const b of p) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k]!, b.pos[k]! - b.half[k]!)
    max[k] = Math.max(max[k]!, b.pos[k]! + b.half[k]!)
  }
  return { min, max }
}

/** whether plan point (x, z) is inside some box */
const covered = (p: Box[], x: number, z: number): boolean => p.some((b) => Math.abs(x - b.pos[0]) <= b.half[0] && Math.abs(z - b.pos[2]) <= b.half[2])

describe('carveColliderBoxes', () => {
  it('is the stock box itself while nothing is cut', () => {
    const p = boxes(carveColliderBoxes(field()))
    expect(p).toHaveLength(1)
    expect(p[0]!.half[0]).toBeCloseTo(0.055, 6)
    expect(p[0]!.half[1]).toBeCloseTo(0.0055, 6)
    expect(p[0]!.pos[1]).toBeCloseTo(0, 6)
  })

  it('follows a disc cut out of a square: the corners and the bore are gone, the disc stays, all on the bottom face', () => {
    const f = field(disc())
    const p = boxes(carveColliderBoxes(f))
    expect(p.length).toBeGreaterThan(4)
    expect(p.length).toBeLessThanOrEqual(CARVE_COLLIDER_MAX_BOXES)
    const b = bounds(p)
    // tight on the disc (r 49.5 mm inside the tool's path), not on the 110 mm square
    for (const k of [0, 2]) {
      expect(b.max[k]!).toBeLessThan(0.053)
      expect(b.max[k]!).toBeGreaterThan(0.045)
      expect(b.min[k]!).toBeGreaterThan(-0.053)
    }
    expect(b.min[1]).toBeCloseTo(-0.0055, 6)
    expect(b.max[1]).toBeCloseTo(0.0055, 6)
    expect(covered(p, 0.054, 0.054)).toBe(false)
    expect(covered(p, 0, 0)).toBe(false)
    expect(covered(p, 0.03, 0)).toBe(true)
    expect(covered(p, -0.02, 0.03)).toBe(true)
  })

  it('keeps a faced top at its own height, and merges it into few boxes', () => {
    // a 1 mm facing pass over the whole top: a tool sweeping rows 6 mm apart at 1 mm under the top
    const segs: number[] = []
    for (let z = -0.06; z <= 0.06; z += 0.006) segs.push(-0.07, 0.0045, z, 0.07, 0.0045, z, 0.005)
    const p = boxes(carveColliderBoxes(field(segs)))
    expect(p).toHaveLength(1)
    expect(p[0]!.pos[1] + p[0]!.half[1]).toBeCloseTo(0.0045, 5)
  })

  it('coarsens to stay under the cap, and is one tight box at a cap of one', () => {
    const f = field(disc())
    const few = boxes(carveColliderBoxes(f, 8))
    expect(few.length).toBeLessThanOrEqual(8)
    expect(few.length).toBeGreaterThan(0)
    const one = boxes(carveColliderBoxes(f, 1))
    expect(one).toHaveLength(1)
    expect(one[0]!.half[0]).toBeLessThan(0.053)
  })

  it('is empty when every cell is cut through', () => {
    const segs: number[] = []
    for (let z = -0.06; z <= 0.06; z += 0.004) segs.push(-0.07, -0.02, z, 0.07, -0.02, z, 0.004)
    expect(carveColliderBoxes(field(segs))).toHaveLength(0)
  })
})
