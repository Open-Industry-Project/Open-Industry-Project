import { describe, expect, it } from 'vitest'
import { UNIT_CASE, UNIT_LAYER, unitLayerFor } from './frame'
import { PALLET_STANDARDS } from './pallet'

/** a case's footprint in the load's frame: [x0, x1, z0, z1] */
const box = (c: { dx: number; dz: number; turned: boolean }, off: number): [number, number, number, number] => {
  const hx = (c.turned ? UNIT_CASE[2] : UNIT_CASE[0]) / 2
  const hz = (c.turned ? UNIT_CASE[0] : UNIT_CASE[2]) / 2
  return [off + c.dx - hx, off + c.dx + hx, c.dz - hz, c.dz + hz]
}

// the standard layer has always stood 3 mm over one end of the default pallet
const OVER = 0.005

describe('unitLayerFor: the layer a unit load stacks on each pallet size', () => {
  it('keeps the standard layer where it stood on the default pallet, and for a size it does not know', () => {
    expect(unitLayerFor(undefined)).toEqual({ layer: UNIT_LAYER, dx: 0.013 })
    expect(unitLayerFor('1219x1016')).toEqual({ layer: UNIT_LAYER, dx: 0.013 })
    expect(unitLayerFor('900x900')).toEqual({ layer: UNIT_LAYER, dx: 0.013 })
  })

  it('fits every size: no case overhangs the pallet and none overlaps another', () => {
    for (const s of PALLET_STANDARDS) {
      const { layer, dx } = unitLayerFor(s.value)
      const boxes = layer.map((c) => box(c, dx))
      for (const [x0, x1, z0, z1] of boxes) {
        expect(x0, s.value).toBeGreaterThanOrEqual(-s.length / 2 - OVER)
        expect(x1, s.value).toBeLessThanOrEqual(s.length / 2 + OVER)
        expect(z0, s.value).toBeGreaterThanOrEqual(-s.width / 2 - OVER)
        expect(z1, s.value).toBeLessThanOrEqual(s.width / 2 + OVER)
      }
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const [a, b] = [boxes[i]!, boxes[j]!]
          const apart = a[1] <= b[0] + 1e-9 || b[1] <= a[0] + 1e-9 || a[3] <= b[2] + 1e-9 || b[3] <= a[2] + 1e-9
          expect(apart, `${s.value}: cases ${i} and ${j}`).toBe(true)
        }
      }
    }
  })

  it('lays four cases on 1200 x 800 mm and on the square sizes, five on 1200 x 1000 mm', () => {
    expect(unitLayerFor('1200x800').layer).toHaveLength(4)
    expect(unitLayerFor('1100x1100').layer).toHaveLength(4)
    expect(unitLayerFor('1200x1000')).toEqual({ layer: UNIT_LAYER, dx: 0 })
  })
})
