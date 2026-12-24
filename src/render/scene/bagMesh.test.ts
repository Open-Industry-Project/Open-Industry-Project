import { expect, it } from 'vitest'
import { bagRestPositions } from '../../core/parcelMesh'
import { BagMesh } from './bagMesh'
import { VERTEX_WORDS } from './mesh'

const half = [0.2, 0.04, 0.15] as const
const rest = () => bagRestPositions(half)
const bag = () => new BagMesh(rest(), [0.4, 0.08, 0.3], [0.1, 0.2, 0.3])
const point = (m: BagMesh, i: number) => [0, 1, 2].map(k => m.vertices[i * VERTEX_WORDS + k]!)

it('closes the film round the contents and lets a flat seam stand out', () => {
  const m = bag()
  expect(m.min[0]).toBeCloseTo(-0.212, 4)
  expect(m.max[2]).toBeCloseTo(0.162, 4)
  expect(m.max[1]).toBeCloseTo(half[1], 3)
  expect([...m.vertices.filter((_, i) => i % VERTEX_WORDS < 10)].every(Number.isFinite)).toBe(true)
  // Two sheets that meet all round enclose a volume, with every face looking outward.
  let volume = 0
  const edges = new Map<string, number>()
  const key = (p: number[]) => p.map(v => Math.round(v * 1e6)).join()
  for (let i = 0; i < m.indices.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map(k => point(m, m.indices[i + k]!)) as [number[], number[], number[]]
    volume += (a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) + a[1]! * (b[2]! * c[0]! - b[0]! * c[2]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!)) / 6
    for (const [p, q] of [[a, b], [b, c], [c, a]] as const) {
      const [s, t] = [key(p), key(q)], side = s < t ? 1 : -1
      const edge = s < t ? s + '|' + t : t + '|' + s
      edges.set(edge, (edges.get(edge) ?? 0) + side)
    }
  }
  expect(volume).toBeGreaterThan(0.5 * 0.4 * 0.3 * 0.08)
  expect([...edges.values()].every(n => n === 0)).toBe(true)
})

it('follows the solver and says when nothing moved', () => {
  const m = bag(), points = rest()
  expect(m.update(points)).toBe(false)
  for (let i = 1; i < points.length; i += 3) points[i]! += 1
  expect(m.update(points)).toBe(true)
  expect(m.min[1]).toBeCloseTo(1 - half[1], 3)
  expect(m.sphere[1]).toBeCloseTo(1, 3)
  points[0] = NaN
  expect(() => m.update(points)).toThrow('Non-finite')
})
