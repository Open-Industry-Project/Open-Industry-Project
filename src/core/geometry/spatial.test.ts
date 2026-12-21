import { describe, expect, it } from 'vitest'
import { rustNearbyBoxes, rustNearbyDiscs, rustSinkLinks } from './partGeometryKernel'

const box = (x: number, z: number, y = 0, size = 1) => ({ x0: x, x1: x + size, z0: z, z1: z + size, y0: y, y1: y + size })

describe('layout spatial queries', () => {
  it('matches exhaustive contact order with vertical gaps and long footprints', () => {
    const boxes = Array.from({ length: 140 }, (_, i) => box(i % 9, (i * 17) % 24, (i % 4) * 0.3, i % 19 ? 1 : 12))
    const pairs = [...rustNearbyBoxes(boxes, boxes, 0.15, 0.4)]
    expect(pairs).toHaveLength(boxes.length)
    for (const [i, [a, near]] of pairs.entries()) {
      expect(a).toBe(boxes[i])
      expect(near).toEqual(boxes.filter(b => a !== b
        && a.x0 - 0.15 < b.x1 && b.x0 - 0.15 < a.x1 && a.z0 - 0.15 < b.z1 && b.z0 - 0.15 < a.z1
        && Math.max(a.y0 - b.y1, b.y0 - a.y1) < 0.4))
    }
  })

  it('keeps touching discs, excludes self and survives nested wasm queries between batches', () => {
    const rows = Array.from({ length: 720 }, (_, i) => ({ x: 0, z: 1.5 * i, r: 0.5 }))
    for (const [a, near] of rustNearbyDiscs(rows, rows, 0.5)) {
      const i = rows.indexOf(a)
      if (i % 50 === 0) expect([...rustNearbyBoxes([box(0, 0)], [box(0, 0)], 0, 0)]).toHaveLength(1)
      expect(near).toEqual([rows[i - 1], rows[i + 1]].filter(Boolean))
    }
  })

  it('ranks sink zones by overlap and plan distance, keeping tied lanes in order', () => {
    const zone = box(0, 0)
    const far = box(5, 5)
    const near = box(1.1, 1.1)
    const diagonal = box(1.14, 1.14)
    const part = (lane: typeof zone, body = far) => ({ lane, body })
    const choices = [part(diagonal, zone), part(near), part(near, zone), part(zone), part(zone, zone)]
    for (let n = 1; n <= 5; n++) {
      expect(rustSinkLinks([[zone], []], choices.slice(0, n))).toEqual([choices.slice(Math.min(n - 1, 3), n), []])
    }
    expect(rustSinkLinks([[zone]], [part(diagonal)])).toEqual([[]])
  })
})
