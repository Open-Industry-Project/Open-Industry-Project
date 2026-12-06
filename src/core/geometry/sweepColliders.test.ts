import { describe, expect, it } from 'vitest'
import type { SweepRow } from '../conveyor/sweepPath'
import { sweepFrames, sweepPoseAt } from '../conveyor/sweepPath'
import { CONVEYOR_BODY_THICKNESS } from '../types'
import { runningSurfaceFlow, runningSurfaceNormal } from './collisionShapes'
import { sweepDeckSubs } from './sweepColliders'

const TWO_PI = Math.PI * 2
const WIDTH = 0.6
// a spiral as one row: 3 turns at a 0.8 m centreline, 3 m of rise
const SPIRAL: SweepRow = { length: 3 * TWO_PI * 0.8, radius: 0.8, rise: 3 }

const key = (p: { x: number; y: number; z: number }): string =>
  `${p.x.toFixed(9)},${p.y.toFixed(9)},${p.z.toFixed(9)}`
const same = (a: number, b: number): boolean => Math.abs(a - b) < 1e-12

describe('sweepDeckSubs facets', () => {
  it('a curve steps at the segment limit and a straight row is one wedge', () => {
    const f = sweepFrames([{ length: 2, radius: 0, rise: 0 }, { length: Math.PI / 2, radius: 1, rise: 0 }])
    const subs = sweepDeckSubs(f, WIDTH, 1, 0, 0, 0)
    expect(subs.length).toBe(1 + 9) // a quarter turn is 90 deg, 9 wedges at the 10 deg limit
    const coarse = sweepDeckSubs(f, WIDTH, 1, 0, 0, 0, { maxSegmentDeg: 30 })
    expect(coarse.length).toBe(1 + 3) // the editor proxy's own step, so a cursor ray is not cast at 100 hulls
  })

  it('neighbouring wedges share the four corners of the section between them, within a row and across rows', () => {
    const f = sweepFrames([{ length: 1, radius: 0, rise: 0.2 }, { length: Math.PI / 2, radius: 1, rise: 0.4 }])
    const subs = sweepDeckSubs(f, WIDTH, 1, 0, 0, 0)
    for (let i = 1; i < subs.length; i++) {
      const prev = new Set(subs[i - 1]!.hull!.map(key))
      const shared = subs[i]!.hull!.filter((p) => prev.has(key(p)))
      // exactly the section they meet at: the two edges, top and bottom. Fewer and the engine keeps the contact a
      // carton's edge makes with the seam inside the body (enhanced internal edge removal needs shared corners).
      expect(shared.length).toBe(4)
    }
    expect(subs[0]!.hull!.length).toBe(8)
  })

  it("every wedge's corners sit on the deck, with the slab below", () => {
    const f = sweepFrames([SPIRAL])
    const subs = sweepDeckSubs(f, WIDTH, 1, 0, 0, 0)
    const risePerStep = 3 / subs.length
    for (const sub of subs) {
      const h = sub.hull!
      expect(h.length).toBe(8)
      const tops = h.filter((p) =>
        h.some((q) => same(q.x, p.x) && same(q.z, p.z) && Math.abs(p.y - q.y - CONVEYOR_BODY_THICKNESS) < 1e-12),
      )
      expect(tops.length).toBe(4) // four on the surface, each with its own point a slab below
      for (const p of tops) {
        // the corner is the half width off the centreline, either side of it
        const d = Math.hypot(p.x - f[0]!.cx, p.z - f[0]!.cz)
        expect(Math.min(Math.abs(d - (0.8 - WIDTH / 2)), Math.abs(d - (0.8 + WIDTH / 2)))).toBeLessThan(1e-9)
      }
      // a climbing wedge spans two sections, each level across the width, one step of the climb apart
      const ys = tops.map((p) => p.y).sort((a, b) => a - b)
      expect(ys[1]! - ys[0]!).toBeLessThan(1e-12)
      expect(ys[3]! - ys[2]!).toBeLessThan(1e-12)
      expect(ys[2]! - ys[1]!).toBeCloseTo(risePerStep, 9)
    }
  })

  it('a spiral climbs a turn of rise between the wedges over one plan point', () => {
    const f = sweepFrames([SPIRAL])
    const subs = sweepDeckSubs(f, WIDTH, 1, 0, 0, 0)
    const perTurn = subs.length / 3
    const first = subs[2]!.hull![0]!
    const second = subs[2 + perTurn]!.hull![0]!
    expect(Math.hypot(second.x - first.x, second.z - first.z)).toBeLessThan(1e-9)
    expect(second.y - first.y).toBeCloseTo(1, 9) // 3 m over 3 turns
  })
})

describe('sweepDeckSubs drive', () => {
  it('a row holds one entry however many wedges it has, so a spiral takes one facet slot', () => {
    const subs = sweepDeckSubs(sweepFrames([SPIRAL]), WIDTH, 1, 0, 0, 0)
    expect(subs.length).toBeGreaterThan(100)
    expect(new Set(subs.map((s) => s.entry)).size).toBe(1)
  })

  it("a curved row's entry turns about the row's centre in world space and carries its climb", () => {
    const f = sweepFrames([SPIRAL])
    // the part a quarter turn round and 4 m out: the centre of turn must move with it
    const subs = sweepDeckSubs(f, WIDTH, 2, 4, -1, Math.PI / 2)
    const e = subs[0]!.entry!
    expect(e.kind).toBe('arc')
    if (e.kind !== 'arc') throw new Error('arc')
    // rotateXZ(cx, cz, yaw) + (worldX, worldZ): local (0, -0.8) yawed a quarter turn lands on -X of the part
    expect(e.cx).toBeCloseTo(4 - 0.8, 9)
    expect(e.cz).toBeCloseTo(-1, 9)
    expect(e.rise).toBeCloseTo(3 / (3 * TWO_PI), 9)
    // the commanded speed is spent along the ramp, so the turn is short of speed / radius by the slope
    expect(e.omegaPerSpeed! * 2).toBeCloseTo(e.omega!, 9)
    expect(Math.hypot(e.omega! * 0.8, e.omega! * e.rise!)).toBeCloseTo(2, 9)
  })

  it("a straight row's entry carries its own direction, so rows of one deck run their own ways", () => {
    // a quarter turn, then a straight ramp: the ramp runs local -Z, not the part's +X
    const f = sweepFrames([{ length: Math.PI / 2, radius: 1, rise: 0 }, { length: 2, radius: 0, rise: 0.5 }])
    const k = 1 / Math.hypot(1, 0.25)
    const flat = sweepDeckSubs(f, WIDTH, 1.5, 0, 0, 0)
    const level = flat[flat.length - 1]!.entry!
    if (level.kind !== 'linear') throw new Error('linear')
    expect(level.dir!.x).toBeCloseTo(0, 9)
    expect(level.dir!.z).toBeCloseTo(-k, 9)
    expect(level.dir!.y).toBeCloseTo(0.25 * k, 9)
    expect(Math.hypot(level.dir!.x, level.dir!.y, level.dir!.z)).toBeCloseTo(1, 9)
    // the baked velocity is the commanded speed along that direction
    expect(Math.hypot(level.vx, level.vy, level.vz)).toBeCloseTo(1.5, 9)
    // and the direction is in world space, as the centre of turn beside it is: a part yawed a quarter turn
    // sends the same row down world -X
    const yawed = sweepDeckSubs(f, WIDTH, 1.5, 0, 0, Math.PI / 2)
    const e = yawed[yawed.length - 1]!.entry!
    if (e.kind !== 'linear') throw new Error('linear')
    expect(e.dir!.x).toBeCloseTo(-k, 9)
    expect(e.dir!.z).toBeCloseTo(0, 9)
    expect(e.dir!.y).toBeCloseTo(0.25 * k, 9)
  })
})

describe('sweepDeckSubs axes', () => {
  it('a wedge carries its own normal and flow, since its pose is identity', () => {
    const f = sweepFrames([{ length: 3, radius: 0, rise: 1.5 }])
    const sub = sweepDeckSubs(f, WIDTH, 1, 0, 0, 0)[0]!
    const n = runningSurfaceNormal(sub)
    const t = runningSurfaceFlow(sub)
    expect(Math.hypot(n.x, n.y, n.z)).toBeCloseTo(1, 9)
    expect(Math.hypot(t.x, t.y, t.z)).toBeCloseTo(1, 9)
    expect(n.x * t.x + n.y * t.y + n.z * t.z).toBeCloseTo(0, 9)
    // the ramp climbs toward +X, so the normal leans back against the travel by the grade
    expect(n.x).toBeLessThan(0)
    expect(Math.atan2(-n.x, n.y)).toBeCloseTo(Math.atan(0.5), 9)
    // read as world up instead, a facet is up to its grade out, and the seam-edge gate takes the support a
    // carton has from a contact leaning off the surface
    expect(n.y).toBeLessThan(1)
  })

  it("a curve's wedges each face their own way along the turn", () => {
    const f = sweepFrames([SPIRAL])
    const subs = sweepDeckSubs(f, WIDTH, 1, 0, 0, 0)
    for (const sub of [subs[0]!, subs[9]!, subs[18]!]) {
      const n = runningSurfaceNormal(sub)
      const t = runningSurfaceFlow(sub)
      expect(n.x * t.x + n.y * t.y + n.z * t.z).toBeCloseTo(0, 9)
      // every wedge of a spiral climbs at the same grade, whichever way round it faces
      expect(n.y).toBeCloseTo(runningSurfaceNormal(subs[0]!).y, 9)
    }
    const mid = sweepPoseAt(f, (f[0]!.row.length / subs.length) * 0.5)!
    expect(runningSurfaceFlow(subs[0]!).x).toBeCloseTo(Math.cos(mid.heading) / Math.hypot(1, mid.grade), 9)
  })

  it('an empty sweep and a zero width give nothing', () => {
    expect(sweepDeckSubs([], WIDTH, 1, 0, 0, 0)).toEqual([])
    expect(sweepDeckSubs(sweepFrames([SPIRAL]), 0, 1, 0, 0, 0)).toEqual([])
  })
})
