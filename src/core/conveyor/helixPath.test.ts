import { describe, expect, it } from 'vitest'
import {
  helixAnglesAt,
  helixCentreRadius,
  helixEnds,
  helixHeightAt,
  helixLeadAt,
  helixOmega,
  helixPoint,
  helixSlopeAt,
  helixSurfaceVelocityLocal,
  helixSweep,
  helixTangent,
  type HelixSpec,
} from './helixPath'

const spec = (o: Partial<HelixSpec> = {}): HelixSpec => ({ innerRadius: 0.5, width: 0.6, turns: 3, height: 3, ccw: true, leadIn: 0.4, leadOut: 0.4, ...o })
const SPECS: HelixSpec[] = [
  spec(),
  spec({ turns: 0.5, height: 0.6, innerRadius: 1.2 }),
  spec({ turns: 6, height: 7, width: 1, ccw: false }),
  spec({ turns: 1.25, height: 1.5, leadIn: 0, leadOut: 0, innerRadius: 0.3 }),
]

describe('helix path', () => {
  it('rises from 0 to the full height, flat at both ends and smooth through the eases', () => {
    for (const s of SPECS) {
      const T = helixSweep(s)
      expect(helixHeightAt(s, 0)).toBe(0)
      expect(helixHeightAt(s, T)).toBeCloseTo(s.height, 9)
      expect(helixSlopeAt(s, 0)).toBe(0)
      expect(helixSlopeAt(s, T)).toBe(0)
      // the slope is the height's derivative everywhere, and never jumps
      let last = 0
      for (let i = 1; i < 400; i++) {
        const t = (T * i) / 400
        const d = 1e-6
        expect((helixHeightAt(s, t + d) - helixHeightAt(s, t - d)) / (2 * d)).toBeCloseTo(helixSlopeAt(s, t), 5)
        expect(Math.abs(helixSlopeAt(s, t) - last)).toBeLessThan(0.05)
        last = helixSlopeAt(s, t)
      }
    }
  })

  it('puts its ends at the lead tips, the outlet one at the full height, facing out along the flow', () => {
    for (const s of SPECS) {
      const rc = helixCentreRadius(s)
      const T = helixSweep(s)
      const hand = s.ccw ? 1 : -1
      const e = helixEnds(s)
      // inlet: on +X at the centre radius, the lead running back toward +Z (ccw) and the end facing that way
      expect(e.back.y).toBe(0)
      expect(e.back.x).toBeCloseTo(rc, 9)
      expect(e.back.z).toBeCloseTo(hand * s.leadIn, 9)
      expect(e.back.outX).toBeCloseTo(0, 9)
      expect(e.back.outZ).toBeCloseTo(hand, 9)
      // outlet: the ramp's end carried on along its tangent by the lead, at the full height
      const p = helixPoint(s, T, rc)
      const tx = -Math.sin(T)
      const tz = -hand * Math.cos(T)
      expect(e.front.y).toBeCloseTo(s.height, 9)
      expect(e.front.x).toBeCloseTo(p.x + tx * s.leadOut, 9)
      expect(e.front.z).toBeCloseTo(p.z + tz * s.leadOut, 9)
      expect(e.front.outX).toBeCloseTo(tx, 9)
      expect(e.front.outZ).toBeCloseTo(tz, 9)
      // both on the centre radius, before their leads
      expect(Math.hypot(p.x, p.z)).toBeCloseTo(rc, 9)
    }
  })

  it('moves its surface along the ramp at every radius, at belt speed on the centreline', () => {
    for (const s of SPECS) {
      const T = helixSweep(s)
      for (const speed of [0.5, -1.2]) {
        for (const t of [T * 0.37, T * 0.61]) {
          const rc = helixCentreRadius(s)
          for (const r of [s.innerRadius, rc, s.innerRadius + s.width]) {
            const p = helixPoint(s, t, r)
            const v = helixSurfaceVelocityLocal(s, speed, p.x, p.z, t)
            // tangent to the ramp at that radius: the plan turn r·dt and the rise dh/dt, in the flow's sense
            const d = 1e-6
            const a = helixPoint(s, t - d, r)
            const b = helixPoint(s, t + d, r)
            const tan = [b.x - a.x, b.y - a.y, b.z - a.z]
            const n = Math.hypot(tan[0]!, tan[1]!, tan[2]!)
            const sp = Math.hypot(v.x, v.y, v.z)
            const along = (v.x * tan[0]! + v.y * tan[1]! + v.z * tan[2]!) / n
            expect(Math.abs(along)).toBeCloseTo(sp, 6)
            expect(Math.sign(along)).toBe(Math.sign(speed))
            if (r === rc) {
              // between the eases the centreline runs at exactly the set speed, along helixTangent
              expect(sp).toBeCloseTo(Math.abs(speed), 9)
              const u = helixTangent(s, t)
              expect((v.x * u.x + v.y * u.y + v.z * u.z) / speed).toBeCloseTo(1, 9)
            }
          }
        }
      }
      // the turn's sense follows the hand: counter-clockwise from above is a positive turn about +Y
      expect(Math.sign(helixOmega(s, 1))).toBe(s.ccw ? 1 : -1)
    }
  })

  it('finds every turn over a plan point, top first, and the leads beside the ramp', () => {
    const s = spec()
    const rc = helixCentreRadius(s)
    const at = helixAnglesAt(s, rc * Math.cos(1), -rc * Math.sin(1))
    expect(at.length).toBe(3)
    expect(at[0]).toBeCloseTo(1 + 4 * Math.PI, 9)
    expect(at[2]).toBeCloseTo(1, 9)
    expect(helixAnglesAt(s, 0.1, 0)).toEqual([]) // inside the inner edge: the column
    expect(helixLeadAt(s, rc, 0.3)).toBe('back')
    const e = helixEnds(s)
    expect(helixLeadAt(s, e.front.x - e.front.outX * 0.1, e.front.z - e.front.outZ * 0.1)).toBe('front')
  })
})
