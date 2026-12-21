import { describe, expect, it } from 'vitest'
import type { SweepRow } from './sweepPath'
import {
  SWEEP_MAX_ROWS,
  SWEEP_MAX_TURNS,
  readSweepRows,
  sweepCandidatesAt,
  sweepFrames,
  sweepLength,
  sweepPoseAt,
  sweepRowBound,
  sweepRowDrive,
} from './sweepPath'

const TWO_PI = Math.PI * 2

// a spiral as one row: 3 turns at a 0.8 m centreline, 3 m of rise
const SPIRAL: SweepRow = { length: 3 * TWO_PI * 0.8, radius: 0.8, rise: 3 }

describe('sweepFrames / sweepPoseAt', () => {
  it('a straight row runs along +X and carries its rise', () => {
    const f = sweepFrames([{ length: 3, radius: 0, rise: 0.5 }])
    expect(sweepLength(f)).toBeCloseTo(3, 9)
    const mid = sweepPoseAt(f, 1.5)!
    expect([mid.x, mid.z, mid.y]).toEqual([1.5, 0, 0.25])
    expect(mid.heading).toBe(0)
    expect(mid.grade).toBeCloseTo(0.5 / 3, 9)
    const end = sweepPoseAt(f, 3)!
    expect([end.x, end.z, end.y]).toEqual([3, 0, 0.5])
  })

  it('a quarter-turn row leaves +X heading -Z, as the arc bed sweeps', () => {
    const f = sweepFrames([{ length: Math.PI / 2, radius: 1, rise: 0 }])
    expect(f[0]!.cx).toBeCloseTo(0, 9)
    expect(f[0]!.cz).toBeCloseTo(-1, 9) // the centre is one radius off the start, across the travel
    const end = sweepPoseAt(f, Math.PI / 2)!
    expect(end.x).toBeCloseTo(1, 9)
    expect(end.z).toBeCloseTo(-1, 9)
    expect(end.heading).toBeCloseTo(Math.PI / 2, 9)
  })

  it('rows accumulate: a straight run into a curve starts the curve where the run ended', () => {
    const f = sweepFrames([
      { length: 2, radius: 0, rise: 0 },
      { length: Math.PI / 2, radius: 1, rise: 0 },
    ])
    expect(f[1]!.start.x).toBeCloseTo(2, 9)
    expect(f[1]!.start.z).toBeCloseTo(0, 9)
    const end = sweepPoseAt(f, sweepLength(f))!
    expect(end.x).toBeCloseTo(3, 9)
    expect(end.z).toBeCloseTo(-1, 9)
  })

  it('poses clamp to the ends rather than running off', () => {
    const f = sweepFrames([{ length: 2, radius: 0, rise: 1 }])
    expect(sweepPoseAt(f, -5)!.y).toBeCloseTo(0, 9)
    expect(sweepPoseAt(f, 99)!.y).toBeCloseTo(1, 9)
    expect(sweepPoseAt([], 0)).toBeNull()
  })
})

describe('sweepCandidatesAt (which surface, where the deck passes over itself)', () => {
  it('a 3-turn spiral answers once per turn over one plan point, a turn of rise apart', () => {
    const f = sweepFrames([SPIRAL])
    // a quarter turn round from the inlet, off the seam where the inlet and outlet share a plan point
    const hp = Math.PI / 2
    const x = f[0]!.cx + 0.8 * Math.sin(hp)
    const z = f[0]!.cz + 0.8 * Math.cos(hp)
    const c = sweepCandidatesAt(f, 0.6, x, z)
    expect(c.length).toBe(3)
    expect(c.map((k) => Number(k.pose.y.toFixed(6)))).toEqual([0.25, 1.25, 2.25]) // 1 m of rise a turn
    expect(c[0]!.s).toBeLessThan(c[1]!.s) // nearest-first in s
    for (const k of c) expect(Math.abs(k.lateral)).toBeLessThan(1e-9) // on the centreline
  })

  it('finds every turn of wide spirals in either direction', () => {
    for (const radius of [3, -3]) {
      const frames = sweepFrames(readSweepRows([[2160, radius, 6, 0]])!)
      const hits = sweepCandidatesAt(frames, 0.6, 3, -radius)
      expect(hits.map(h => Number(h.pose.y.toFixed(6)))).toEqual([0.25, 1.25, 2.25, 3.25, 4.25, 5.25])
    }
  })

  it('the inlet and outlet of a whole-turn spiral both answer over the shared plan point', () => {
    const f = sweepFrames([SPIRAL])
    const c = sweepCandidatesAt(f, 0.6, 0, 0)
    // the outlet sits directly over the inlet, so a point there is under four decks, not three
    expect(c.map((k) => Number(k.pose.y.toFixed(6)))).toEqual([0, 1, 2, 3])
  })

  it('a point off the deck answers with nothing, inside or outside the ring', () => {
    const f = sweepFrames([SPIRAL])
    const inner = sweepCandidatesAt(f, 0.6, 0, -0.8) // the column at the centre
    expect(inner).toEqual([])
    const outer = sweepCandidatesAt(f, 0.6, 0, 0.4) // past the outer edge (0.8 + 0.3)
    expect(outer).toEqual([])
  })

  it('a straight row answers once, and only within its width and its length', () => {
    const f = sweepFrames([{ length: 3, radius: 0, rise: 0 }])
    expect(sweepCandidatesAt(f, 0.6, 1.5, 0).length).toBe(1)
    expect(sweepCandidatesAt(f, 0.6, 1.5, 0.29).length).toBe(1)
    expect(sweepCandidatesAt(f, 0.6, 1.5, 0.31)).toEqual([]) // beside the deck
    expect(sweepCandidatesAt(f, 0.6, 3.2, 0)).toEqual([]) // past the end
    expect(sweepCandidatesAt(f, 0.6, -0.2, 0)).toEqual([]) // before the start
  })

  it('answers over its own centreline whichever way the row turns', () => {
    // The inversion reads a point's heading about the turn centre, and on a row of NEGATIVE radius the deck is
    // on the far side of that centre. Taken without the radius sign every reading is half a revolution out, and
    // a left-turning deck answered with nothing under any point of itself: no drop-rest, no sensing, no pilot.
    for (const radius of [1, -1, 0.6, -0.6]) {
      const f = sweepFrames(readSweepRows([[135, radius, 0.4, 0]])!)
      const total = sweepLength(f)
      for (let i = 0; i <= 6; i++) {
        const s = (total * i) / 6
        const p = sweepPoseAt(f, s)!
        const got = sweepCandidatesAt(f, 0.6, p.x, p.z)
        expect(got.length, `radius ${radius} at s=${s.toFixed(3)}`).toBeGreaterThan(0)
        // and it answers with the place it was asked about, not some other turn's
        expect(Math.min(...got.map((k) => Math.abs(k.s - s)))).toBeLessThan(1e-6)
        expect(Math.min(...got.map((k) => Math.abs(k.lateral)))).toBeLessThan(1e-9)
      }
    }
  })

  it('a row bound rejects a plan point before any inversion', () => {
    const straight = sweepRowBound(sweepFrames([{ length: 3, radius: 0, rise: 0 }])[0]!, 0.6)
    expect(straight.annulus).toBe(false)
    const curved = sweepRowBound(sweepFrames([SPIRAL])[0]!, 0.6)
    expect(curved.annulus).toBe(true)
    if (curved.annulus) {
      expect(curved.r0).toBeCloseTo(0.5, 9)
      expect(curved.r1).toBeCloseTo(1.1, 9)
    }
  })
})

describe('sweepRowDrive (the host owns the trigonometry)', () => {
  it("a level curve turns at speed / radius, the arc bed's own rule", () => {
    const f = sweepFrames([{ length: Math.PI / 2, radius: 1.25, rise: 0 }])
    const d = sweepRowDrive(f[0]!, 2)
    expect(d.omega).toBeCloseTo(2 / 1.25, 9)
    expect(d.risePerRad).toBe(0)
  })

  it('a spiral surface runs at the commanded speed along the ramp, not along its plan arc', () => {
    const f = sweepFrames([SPIRAL])
    const d = sweepRowDrive(f[0]!, 1.5)
    // the facet carries omega about the column plus omega * risePerRad upward: together, belt speed
    const horizontal = d.omega * 0.8
    const vertical = d.omega * d.risePerRad
    expect(Math.hypot(horizontal, vertical)).toBeCloseTo(1.5, 9)
    expect(horizontal).toBeLessThan(1.5) // the plan rate is short of belt speed by the slope
    expect(d.risePerRad).toBeCloseTo(3 / (3 * TWO_PI), 9) // 1 m a turn
  })

  it('a straight ramp carries cargo up the slope at the commanded speed', () => {
    const f = sweepFrames([{ length: 3, radius: 0, rise: 0.5 }])
    const d = sweepRowDrive(f[0]!, 1)
    expect(Math.hypot(d.vx, d.vy, d.vz)).toBeCloseTo(1, 9)
    expect(d.vy / d.vx).toBeCloseTo(0.5 / 3, 9) // along the row's own grade
    expect(d.omega).toBe(0)
  })

  it('a negative speed runs the deck back', () => {
    const f = sweepFrames([SPIRAL])
    expect(sweepRowDrive(f[0]!, -1).omega).toBeCloseTo(-sweepRowDrive(f[0]!, 1).omega, 9)
  })
})

describe('readSweepRows (the declared spelling)', () => {
  it('a straight row declares metres', () => {
    expect(readSweepRows([[3, 0, 0.5, 0]])).toEqual([{ length: 3, radius: 0, rise: 0.5 }])
    expect(readSweepRows([[3, 0]])).toEqual([{ length: 3, radius: 0, rise: 0 }]) // a missing rise is level
    // a radius too large to turn measurably is a straight row, so its extent is metres too
    expect(readSweepRows([[4, 5000, 0, 0]])).toEqual([{ length: 4, radius: 5000, rise: 0 }])
  })

  it('a curved row declares degrees of turn, so a spiral needs no trigonometry', () => {
    // three turns at 0.8 m: the author writes the turn, not 3 x 2pi x 0.8
    expect(readSweepRows([[1080, 0.8, 3, 0]])).toEqual([{ length: 3 * TWO_PI * 0.8, radius: 0.8, rise: 3 }])
    const quarter = readSweepRows([[90, 1.25, 0, 0]])!
    expect(quarter[0]!.length).toBeCloseTo((Math.PI / 2) * 1.25, 12)
    // the radius sign still decides which way it turns, so the extent stays positive
    expect(readSweepRows([[90, -1.25, 0, 0]])![0]!.length).toBeCloseTo((Math.PI / 2) * 1.25, 12)
  })

  it('refuses what it cannot build rather than quietly flattening it', () => {
    expect(readSweepRows([])).toBeNull()
    expect(readSweepRows(null)).toBeNull()
    expect(readSweepRows([[0, 1, 0, 0]])).toBeNull() // a row of no extent
    expect(readSweepRows([[-2, 1, 0, 0]])).toBeNull()
    expect(readSweepRows([[3, Number.NaN, 0, 0]])).toBeNull()
    expect(readSweepRows([[3, 0, Number.POSITIVE_INFINITY, 0]])).toBeNull()
    expect(readSweepRows([[3, 1, 0, 5]])).toBeNull() // bank is reserved, so a declared one is refused
    expect(readSweepRows(['3, 1, 0, 0'])).toBeNull()
  })

  it('caps the rows and the turning, since a deck is cut into a facet per 10 degrees', () => {
    const one = [1, 1, 0, 0]
    expect(readSweepRows(Array.from({ length: SWEEP_MAX_ROWS }, () => one))).not.toBeNull()
    expect(readSweepRows(Array.from({ length: SWEEP_MAX_ROWS + 1 }, () => one))).toBeNull()
    // a mistyped extent is the way to ask for a hundred thousand facets
    expect(readSweepRows([[(SWEEP_MAX_TURNS - 1) * 360, 0.5, 0, 0]])).not.toBeNull()
    expect(readSweepRows([[(SWEEP_MAX_TURNS + 1) * 360, 0.5, 0, 0]])).toBeNull()
    // a long straight row is no such cost, so metres alone are not capped
    expect(readSweepRows([[5000, 0, 0, 0]])).not.toBeNull()
  })
})
