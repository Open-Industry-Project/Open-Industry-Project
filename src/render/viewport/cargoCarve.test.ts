import { describe, expect, it } from 'vitest'
import { CarveField, emptyCarveRect } from '../../core/carve'
import { CarvedMesh } from './cargoCarve'

/** the drawn triangles' area by facing (up, down, side), and how many turn against their vertex normal */
function survey(m: CarvedMesh): { up: number; down: number; side: number; drawn: number; back: number; verts: number } {
  const p = m.geometry.getAttribute('position').array as Float32Array
  const n = m.geometry.getAttribute('normal').array as Float32Array
  for (let i = 0; i < p.length; i++) expect(Number.isFinite(p[i]!) && Number.isFinite(n[i]!)).toBe(true)
  const idx = m.geometry.getIndex()!.array
  let up = 0, down = 0, side = 0, drawn = 0, back = 0
  for (let q = 0; q < idx.length; q += 3) {
    const a = idx[q]! * 3, b = idx[q + 1]! * 3, c = idx[q + 2]! * 3
    const ux = p[b]! - p[a]!, uy = p[b + 1]! - p[a + 1]!, uz = p[b + 2]! - p[a + 2]!
    const vx = p[c]! - p[a]!, vy = p[c + 1]! - p[a + 1]!, vz = p[c + 2]! - p[a + 2]!
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx
    const area = Math.hypot(cx, cy, cz) / 2
    if (area < 1e-12) continue
    drawn++
    if (cx * n[a]! + cy * n[a + 1]! + cz * n[a + 2]! < 0) back++
    if (cy > 0.9 * area * 2) up += area
    else if (cy < -0.9 * area * 2) down += area
    else side += area
  }
  return { up, down, side, drawn, back, verts: p.length / 3 }
}

describe('CarvedMesh', () => {
  it('stays finite, faces out and matches a fresh build after a bore and a circular pass', () => {
    const f = new CarveField({ min: [-0.075, 0, -0.075], max: [0.075, 0.05, 0.075], cell: 0.001 })
    f.stamp([0, 0.03, 0, 0, 0.03, 0, 0.01], 0, emptyCarveRect())
    const m = new CarvedMesh(f)
    for (let a = 0; a < 200; a++) {
      const r = emptyCarveRect()
      f.stamp([0.02 * Math.cos(a / 30), 0.02, 0.02 * Math.sin(a / 30), 0.02 * Math.cos((a + 1) / 30), 0.02, 0.02 * Math.sin((a + 1) / 30), 0.004], 0, r)
      if (r[2]! >= 0) m.update(r[0]!, r[1]!, r[2]!, r[3]!)
      // a few tiles a frame, as the view rewrites them
      m.flush(6)
    }
    m.flush()
    const s = survey(m)
    expect(s.drawn).toBeGreaterThan(5_000)
    expect(s.back).toBe(0)
    // the rewritten tiles cover the same surface as a mesh built from the finished field: nothing stale, no gap
    const fresh = survey(new CarvedMesh(f))
    expect(s.up).toBeCloseTo(fresh.up, 7)
    expect(s.down).toBeCloseTo(fresh.down, 7)
    expect(s.side).toBeCloseTo(fresh.side, 7)
    // the top and the bottom each cover the stock's plan once (nothing is cut through here)
    expect(s.up).toBeCloseTo(0.15 * 0.15, 7)
    expect(s.down).toBeCloseTo(0.15 * 0.15, 7)
  })

  it('draws a through-hole with no bottom under it, and fresh stock as a few fans', () => {
    const f = new CarveField({ min: [-0.075, 0, -0.075], max: [0.075, 0.05, 0.075], cell: 0.001 })
    const stock = survey(new CarvedMesh(f))
    // 10 x 10 tiles of two fans each, plus the four sides a cell at a time (a quad a cell each face was 90k)
    expect(stock.drawn).toBeLessThan(20_000)
    f.stamp([0, 0.06, 0, 0, -0.01, 0, 0.01], 0, emptyCarveRect())
    const s = survey(new CarvedMesh(f))
    expect(s.back).toBe(0)
    const hole = 0.15 * 0.15 - s.up
    // the hole's area, to within the cells along its outline
    expect(hole).toBeGreaterThan(Math.PI * 0.0095 ** 2)
    expect(hole).toBeLessThan(Math.PI * 0.0105 ** 2)
    expect(s.down).toBeCloseTo(s.up, 7)
  })
})
