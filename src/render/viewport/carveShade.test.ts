import { describe, expect, it } from 'vitest'
import { CarveField, emptyCarveRect } from '../../core/carve'
import { CarveCorners, CarveShade } from './carveShade'

/** a 60 x 20 x 60 mm stock about the origin, 1.5 mm cells */
function field(): CarveField {
  return new CarveField({ min: [-0.03, 0, -0.03], max: [0.03, 0.02, 0.03], cell: 0.0015 })
}

/** a plunge of a tool of radius r at (x, z) down to height y */
function plunge(f: CarveField, x: number, z: number, y: number, r: number): void {
  f.stamp([x, y, z, x, y, z, r], 0, emptyCarveRect())
}

describe('CarveCorners', () => {
  it('puts the outline of a round bore on its circle, well under a cell off', () => {
    const f = field()
    const r = 0.0071
    plunge(f, 0.0003, -0.0002, 0.01, r)
    const c = new CarveCorners(f)
    let worst = 0, walls = 0, worstDot = 1
    for (let q = 0; q < c.mid.length; q++) {
      if (c.mid[q]! < 0) continue
      walls++
      const d = Math.hypot(c.x[q]! - 0.0003, c.z[q]! + 0.0002)
      worst = Math.max(worst, Math.abs(d - r))
      // the wall normal points into the bore, along the radius (not snapped to eight directions)
      const dot = (c.wx[q]! * (0.0003 - c.x[q]!) + c.wz[q]! * (-0.0002 - c.z[q]!)) / d
      expect(dot).toBeGreaterThan(0)
      worstDot = Math.min(worstDot, dot)
    }
    expect(walls).toBeGreaterThan(20)
    expect(worstDot).toBeGreaterThan(Math.cos((12 * Math.PI) / 180))
    // a corner left on the grid could be up to ~0.7 cell (1 mm) off; on the circle it is a small share of one
    expect(worst).toBeLessThan(0.0004)
  })

  it('leaves corners on the grid where no wall meets them', () => {
    const f = field()
    const c = new CarveCorners(f)
    expect(c.x[5]).toBeCloseTo(f.x0 + 5 * f.cx, 6)
    expect(c.mid[5]).toBe(-1)
  })
})

describe('CarveShade', () => {
  it('darkens a pocket floor toward its wall and leaves open stock bright', () => {
    const f = field()
    // a wide shallow pocket over x < 0
    for (let z = -0.03; z <= 0.03; z += 0.002) f.stamp([-0.04, 0.016, z, -0.002, 0.016, z, 0.003], 0, emptyCarveRect())
    const s = new CarveShade(f)
    const k = Math.floor(f.nz / 2)
    const wallI = Math.floor((-0.002 + 0.003 - f.x0) / f.cx) // first standing cell column, roughly
    let edge = -1
    for (let i = 0; i < f.nx; i++) if (f.h[k * f.nx + i]! > 0.019) { edge = i; break }
    expect(edge).toBeGreaterThan(0)
    expect(Math.abs(edge - wallI)).toBeLessThanOrEqual(2)
    const nearWall = s.ao[k * f.nx + edge - 1]!
    const farFloor = s.ao[k * f.nx + 2]!
    const top = s.ao[k * f.nx + f.nx - 3]!
    expect(nearWall).toBeLessThan(farFloor)
    expect(farFloor).toBeGreaterThan(0.95)
    expect(top).toBe(1)
  })

  it('a small update reaches only the cells round the change', () => {
    const f = field()
    const s = new CarveShade(f)
    f.h[30 * f.nx + 30] = 0.005
    s.update(30, 30, 30, 30)
    expect(s.ao[30 * f.nx + 31]!).toBe(1) // beside a hole is not under it
    expect(s.ao[30 * f.nx + 30]!).toBeLessThan(0.8)
  })
})
