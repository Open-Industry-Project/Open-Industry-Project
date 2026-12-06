import { describe, expect, it } from 'vitest'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { FACET_STRIDE, syncFacet } from './conveyorContacts'

// The facet table's free blocks are reused first-fit (conveyorFacets.ts), so one slot can hold a linear facet for
// one part and, once that part is released, an arc facet for the next. The native listener adds an arc facet's
// linear slots to its turn (vendor/jolt-physics-src patch 0009), so an arc facet must write those slots rather
// than leave the last occupant's surface velocity in them.
describe('syncFacet leaves no stale velocity in a reused slot', () => {
  const S = FACET_STRIDE // slot 1, so a wrong offset lands on slot 0 and fails

  it('an arc facet written over a linear one clears the carry', () => {
    const t = new Float64Array(2 * FACET_STRIDE)
    const linear: ConveyorEntry = { kind: 'linear', vx: 1.5, vy: -0.25, vz: 0.75 }
    syncFacet(t, linear, 1)
    expect([t[S + 1], t[S + 2], t[S + 3]]).toEqual([1.5, -0.25, 0.75])

    const arc: ConveyorEntry = { kind: 'arc', cx: 2, cz: 3, omega: 0.5 }
    syncFacet(t, arc, 1)
    expect(t[S]).toBe(2)
    expect([t[S + 4], t[S + 5], t[S + 6]]).toEqual([0.5, 2, 3])
    // without these the curve carries the released conveyor's velocity on top of its own turn
    expect([t[S + 1], t[S + 2], t[S + 3]]).toEqual([0, 0, 0])
  })

  it("an arc facet's climb is the one linear slot it carries", () => {
    const t = new Float64Array(2 * FACET_STRIDE)
    // a quarter metre of rise per radian, turning at 2 rad/s: half a metre a second up
    syncFacet(t, { kind: 'arc', cx: 0, cz: 0, omega: 2, rise: 0.25 }, 1)
    expect(t[S + 2]).toBeCloseTo(0.5, 12)
    expect([t[S + 1], t[S + 3]]).toEqual([0, 0]) // the turn already has the horizontal motion
  })

  it('a linear facet written over an arc one sets its own carry', () => {
    const t = new Float64Array(2 * FACET_STRIDE)
    syncFacet(t, { kind: 'arc', cx: 2, cz: 3, omega: 0.5 }, 1)
    syncFacet(t, { kind: 'linear', vx: 0.4, vy: 0, vz: -0.2 }, 1)
    expect(t[S]).toBe(1)
    expect([t[S + 1], t[S + 2], t[S + 3]]).toEqual([0.4, 0, -0.2])
  })
})
