import { describe, expect, it } from 'vitest'
import { HELIX_LEAD_LIFT, HELIX_RISE_LIFT, HELIX_TURNS_OUT, helixInletSwing, helixHandleLocal, helixHandlePlaneY, helixLeadLine, helixRadialValue, helixSnapTurns, helixTurnsAt } from './helixHandles'
import { helixCentreRadius, helixEnds, helixPoint, helixSweep, type HelixSpec } from './helixPath'

const spec = (o: Partial<HelixSpec> = {}): HelixSpec => ({ innerRadius: 0.5, width: 0.6, turns: 3, height: 3, ccw: true, leadIn: 0.4, leadOut: 0.4, ...o })

describe('spiral handles', () => {
  it('put the rise dot over the outlet and the turns dot on its outer edge, at the outlet height', () => {
    for (const s of [spec(), spec({ turns: 2.25, ccw: false }), spec({ turns: 0.5, height: 0.8 })]) {
      const T = helixSweep(s)
      const top = helixPoint(s, T, helixCentreRadius(s))
      const rise = helixHandleLocal(s, 'rise')
      expect(rise.x).toBeCloseTo(top.x, 9)
      expect(rise.z).toBeCloseTo(top.z, 9)
      expect(rise.y).toBeCloseTo(s.height + HELIX_RISE_LIFT, 9)
      const turns = helixHandleLocal(s, 'turns')
      expect(Math.hypot(turns.x, turns.z)).toBeCloseTo(s.innerRadius + s.width + HELIX_TURNS_OUT, 9)
      expect(turns.y).toBeCloseTo(s.height, 9)
      expect(helixHandlePlaneY(s, 'turns')).toBeCloseTo(s.height, 9)
      expect(helixHandlePlaneY(s, 'rise')).toBeNull()
    }
  })

  it('reads the turns off the bearing round the column, to any angle, counting on past a whole turn', () => {
    const s = spec()
    const at = (turns: number, r = 1): [number, number] => [r * Math.cos(turns * 2 * Math.PI), -r * Math.sin(turns * 2 * Math.PI)]
    expect(helixTurnsAt(s, ...at(3), 3)).toBeCloseTo(3, 9)
    expect(helixTurnsAt(s, ...at(3.25), 3)).toBeCloseTo(3.25, 9)
    expect(helixTurnsAt(s, ...at(2.6), 3)).toBeCloseTo(2.6, 9)
    // dragged round step by step it keeps counting: 3 -> 4.5 without jumping back a turn
    let t = 3
    for (let k = 1; k <= 6; k++) t = helixTurnsAt(s, ...at(3 + k * 0.25), t)
    expect(t).toBeCloseTo(4.5, 9)
    // a clockwise spiral counts the other way round
    const cw = spec({ ccw: false })
    expect(helixTurnsAt(cw, Math.cos(0.5 * Math.PI), Math.sin(0.5 * Math.PI), 3)).toBeCloseTo(3.25, 9)
  })

  it('holds a turns drag on a quarter turn only within a few degrees of one', () => {
    expect(helixSnapTurns(3 + 4 / 360)).toBe(3)
    expect(helixSnapTurns(2.75 - 3 / 360)).toBe(2.75)
    expect(helixSnapTurns(3 + 8 / 360)).toBeCloseTo(3 + 8 / 360, 12)
    expect(helixSnapTurns(2.6)).toBe(2.6)
  })

  it('puts each lead dot on its tip and drags it along the lead from the ramp end', () => {
    const s = spec({ leadIn: 0.3, leadOut: 0.9 })
    for (const [h, lead] of [['inletLead', 0.3], ['outletLead', 0.9]] as const) {
      const dot = helixHandleLocal(s, h)
      const line = helixLeadLine(s, h)
      expect(dot.x - line.x).toBeCloseTo(line.dx * lead, 9)
      expect(dot.z - line.z).toBeCloseTo(line.dz * lead, 9)
      expect(dot.y).toBeCloseTo((h === 'inletLead' ? 0 : s.height) + HELIX_LEAD_LIFT, 9)
      expect(helixHandlePlaneY(s, h)).toBeNull()
    }
  })

  it('swings the inlet round the column with the outlet held where it is', () => {
    for (const s of [spec(), spec({ ccw: false, turns: 2.4 })]) {
      const yaw = 0.3
      const outletWorld = (sp: HelixSpec, y: number): number[] => {
        const e = helixEnds(sp).front
        const c = Math.cos(y)
        const sn = Math.sin(y)
        return [e.x * c + e.z * sn, e.y, -e.x * sn + e.z * c, Math.atan2(-(-e.outX * sn + e.outZ * c), e.outX * c + e.outZ * sn)]
      }
      const before = outletWorld(s, yaw)
      const r = helixInletSwing(s, yaw, 0.9, 0.5, 6, false)
      expect(r.turns).toBeCloseTo(s.turns - 0.9 / (2 * Math.PI), 9)
      const after = outletWorld({ ...s, turns: r.turns }, r.yaw)
      for (let i = 0; i < 4; i++) expect(after[i]).toBeCloseTo(before[i]!, 9)
      // held on a quarter turn of the world near one, and the turns clamp holds the outlet too
      expect(helixInletSwing(s, 0, (s.ccw ? 1 : -1) * (Math.PI / 2 - 0.03), 0.5, 6, true).yaw).toBeCloseTo(Math.PI / 2, 12)
      const clamped = helixInletSwing(s, yaw, 100, 0.5, 6, false)
      expect(clamped.turns).toBe(0.5)
      const kept = outletWorld({ ...s, turns: clamped.turns }, clamped.yaw)
      for (let i = 0; i < 4; i++) expect(kept[i]).toBeCloseTo(before[i]!, 9)
    }
  })

  it('keeps the radius dots high on the ramp, away from the move gizmo at the origin', () => {
    const s = spec()
    expect(helixHandleLocal(s, 'innerRadius').y).toBeGreaterThan(s.height * 0.8)
  })

  it('reads the inner radius and the width off the distance from the axis', () => {
    const s = spec()
    expect(helixRadialValue(s, 'innerRadius', 0.42, -0.4)).toBeCloseTo(Math.hypot(0.42, 0.4), 9)
    expect(helixRadialValue(s, 'width', 0, -1.3)).toBeCloseTo(0.8, 9)
    // the radius dots sit on the edges they move
    const inner = helixHandleLocal(s, 'innerRadius')
    const outer = helixHandleLocal(s, 'width')
    expect(helixRadialValue(s, 'innerRadius', inner.x, inner.z)).toBeCloseTo(s.innerRadius, 9)
    expect(helixRadialValue(s, 'width', outer.x, outer.z)).toBeCloseTo(s.width, 9)
    expect(inner.y).toBeCloseTo(helixHandlePlaneY(s, 'innerRadius')!, 9)
  })
})
