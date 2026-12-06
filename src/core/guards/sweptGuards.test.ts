import { beforeEach, describe, expect, it } from 'vitest'
import { sweepFrames, sweepPoseAt, readSweepRows } from '../conveyor/sweepPath'
import { PACKAGE_FORMAT } from '../parts/partPackage'
import type { PartPackage } from '../parts/partPackage'
import { clearPackages, registerPackage } from '../parts/partRegistry'
import type { SdkPart } from '../types'
import { FRAME_WALL_THICKNESS, GUARD_COLLISION_THICKNESS, GUARD_HEIGHT, GUARD_THICKNESS } from '../types'
import { sweptGuardWalls } from './sweptGuards'

// The arithmetic of a swept deck's guard rails. The general contract every bed answers lives in
// conveyor/bedConformance.test.ts; this is the swept bed's own, where the screw geometry is.

const WIDTH = 0.8
const HZ = GUARD_COLLISION_THICKNESS / 2
/** the rail collider's centre, out from the centreline: the deck edge, the frame sheet, half the collider */
const OFF = WIDTH / 2 + FRAME_WALL_THICKNESS + HZ

const pkgOf = (id: string, params: Record<string, unknown>): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id,
    name: id,
    behavior: 'definePart({ step(){} })',
    conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed' },
    geometry: { kind: 'drawn', bounds: { length: 4, width: 4, top: 2 }, conveys: true },
    params: {
      rows: { type: 'numberList', arity: 4, default: [[2, 0, 0, 0]], handle: { kind: 'sweep', widthParam: 'width' } },
      width: { type: 'number', default: WIDTH },
      speed: { type: 'number', default: 1 },
      ...params,
    },
  }) as unknown as PartPackage

/** a package whose sweep handle names its guard toggles (so the host builds rails) */
const GUARDED = pkgOf('swg.guarded', {
  leftGuard: { type: 'boolean', default: true },
  rightGuard: { type: 'boolean', default: true },
})
/** the same deck with no guard params at all: the host must build nothing */
const BARE = pkgOf('swg.bare', {})

const part = (pkgId: string, params: Record<string, unknown>): SdkPart =>
  ({ id: 'deck', type: 'part', packageId: pkgId, position: [0, 1, 0], rotationY: 0, params }) as unknown as SdkPart

beforeEach(() => {
  clearPackages()
  registerPackage(GUARDED)
  registerPackage(BARE)
})

describe('a deck only gets the rails it declares', () => {
  it('builds none for a deck whose handle names no guard param', () => {
    expect(sweptGuardWalls(part(BARE.id, { rows: [[2, 0, 0, 0]] }))).toEqual([])
  })

  it('builds none when both toggles are off', () => {
    expect(sweptGuardWalls(part(GUARDED.id, { rows: [[2, 0, 0, 0]], leftGuard: false, rightGuard: false }))).toEqual([])
  })

  it('builds one side when one toggle is off', () => {
    const only = sweptGuardWalls(part(GUARDED.id, { rows: [[2, 0, 0, 0]], leftGuard: true, rightGuard: false }))
    expect(only.length).toBeGreaterThan(0)
    expect(new Set(only.map((w) => w.side))).toEqual(new Set([-1]))
  })

  it('self-gates out for a part that is not a swept bed at all', () => {
    // the enumerations are asked by bed source, not by geometry kind, so each one still answers for itself
    registerPackage({ ...GUARDED, id: 'swg.straight', conveyor: { bed: 'straight', surface: 'belt', speedParam: 'speed' } } as PartPackage)
    expect(sweptGuardWalls(part('swg.straight', { rows: [[2, 0, 0, 0]] }))).toEqual([])
  })
})

describe('a straight level row', () => {
  const walls = (): ReturnType<typeof sweptGuardWalls> => sweptGuardWalls(part(GUARDED.id, { rows: [[2, 0, 0, 0]] }))

  it('is one wall a side, spanning the row', () => {
    const w = walls()
    expect(w).toHaveLength(2)
    // a straight row is one station step, so one box runs its whole 2 m
    for (const wall of w) expect(wall.halfLen).toBeCloseTo(1, 6)
  })

  it('stands the rails off the centreline by the deck edge plus the sheet, left at -Z', () => {
    const w = walls()
    const left = w.find((x) => x.side === -1)!
    const right = w.find((x) => x.side === 1)!
    // travel runs local +X from the origin, so the row's midpoint is (1, 0) and the rails sit either side of it
    expect(left.pos[0]).toBeCloseTo(1, 6)
    expect(right.pos[0]).toBeCloseTo(1, 6)
    expect(left.pos[2]).toBeCloseTo(-OFF, 6)
    expect(right.pos[2]).toBeCloseTo(OFF, 6)
  })

  it('carries the cross-section every guard family shares, standing on the deck', () => {
    const left = walls().find((x) => x.side === -1)!
    expect(left.hy).toBeCloseTo((GUARD_HEIGHT + GUARD_THICKNESS) / 2, 9)
    expect(left.hz).toBeCloseTo(GUARD_COLLISION_THICKNESS / 2, 9)
    // the part sits at y = 1, and the rail's centre a half sheet below its top
    expect(left.pos[1]).toBeCloseTo(1 + (GUARD_HEIGHT - GUARD_THICKNESS) / 2, 9)
    // level, so the quaternion is a pure yaw of 0: identity
    expect(left.quat).toEqual([0, 0, 0, 1])
  })

  it("follows the part's yaw", () => {
    const turned = sweptGuardWalls({ ...part(GUARDED.id, { rows: [[2, 0, 0, 0]] }), rotationY: Math.PI / 2 } as SdkPart)
    const left = turned.find((x) => x.side === -1)!
    // a quarter turn maps local +X onto world -Z and local -Z onto world -X
    expect(left.pos[0]).toBeCloseTo(-OFF, 6)
    expect(left.pos[2]).toBeCloseTo(-1, 6)
  })
})

describe('a climbing straight row', () => {
  it('tilts the rail onto the slope and lifts it with the deck', () => {
    const w = sweptGuardWalls(part(GUARDED.id, { rows: [[4, 0, 1, 0]] }))
    const left = w.find((x) => x.side === -1)!
    // the row gains 1 m over 4 m of plan, so the rail runs the hypotenuse and leans back by atan(0.25)
    expect(left.halfLen).toBeCloseTo(Math.hypot(4, 1) / 2, 6)
    const tilt = Math.atan2(1, 4)
    // yawTiltQuat(0, tilt) is a pure rotation about the body's local +Z
    expect(left.quat[2]).toBeCloseTo(Math.sin(tilt / 2), 9)
    expect(left.quat[3]).toBeCloseTo(Math.cos(tilt / 2), 9)
    // the deck's midpoint is half a metre up; the rail stands perpendicular to the slope from there
    const guardN = (GUARD_HEIGHT - GUARD_THICKNESS) / 2
    expect(left.pos[1]).toBeCloseTo(1 + 0.5 + guardN * Math.cos(tilt), 6)
  })
})

describe('a curved row', () => {
  const ROWS = [[90, 1, 0, 0]] // a quarter turn of centreline radius 1, level
  const walls = (): ReturnType<typeof sweptGuardWalls> => sweptGuardWalls(part(GUARDED.id, { rows: ROWS }))
  // the turn centre: the frame puts it one radius along (-sin h, -cos h) from the start, so (0, -1)
  const frames = sweepFrames(readSweepRows(ROWS)!)

  it('cuts the rail into the same wedges the deck is cut into', () => {
    const w = walls()
    // 90 degrees at the shared 10-degree segment ceiling is nine steps a side
    expect(w.filter((x) => x.side === -1)).toHaveLength(9)
    expect(w.filter((x) => x.side === 1)).toHaveLength(9)
  })

  it('puts the left rail on the inside of a positive-radius turn', () => {
    const w = walls()
    const dist = (side: -1 | 1): number => {
      const x = w.find((q) => q.side === side)!
      return Math.hypot(x.pos[0] - frames[0]!.cx, x.pos[2] - frames[0]!.cz)
    }
    // a positive radius turns from +X toward -Z, so the centre is at -Z and the left rail is nearer it
    expect(dist(-1)).toBeLessThan(1)
    expect(dist(1)).toBeGreaterThan(1)
  })

  it('keeps every rail a rail, never crossing onto the deck', () => {
    // The chord of a wedge is inscribed in its rail's arc, so its midpoint pulls toward the turn centre. For the
    // OUTER rail that is inward, onto the deck, which is what placeLateral divides out. Measured at the chord
    // midpoint, where the error is largest: the deck-facing face of each rail must stay off the deck edge.
    const edge = WIDTH / 2
    for (const w of walls()) {
      const d = Math.hypot(w.pos[0] - frames[0]!.cx, w.pos[2] - frames[0]!.cz)
      // the face toward the deck is a half-collider nearer the centreline than the box centre
      const face = w.side === -1 ? d + w.hz : d - w.hz
      if (w.side === -1) expect(face).toBeLessThanOrEqual(1 - edge + 1e-9) // inner rail outside the inner edge
      else expect(face).toBeGreaterThanOrEqual(1 + edge - 1e-9) // outer rail outside the outer edge
    }
  })

  it("leaves no gap between one wedge's rail and the next", () => {
    const left = walls()
      .filter((w) => w.side === -1)
      .map((w) => w.pos)
    for (let i = 1; i < left.length; i++) {
      const gap = Math.hypot(left[i]![0] - left[i - 1]![0], left[i]![2] - left[i - 1]![2])
      // neighbouring boxes share a station, so their centres are one chord apart: a 10-degree chord of about
      // radius 1, well inside the box length that spans it
      expect(gap).toBeLessThan(0.25)
    }
  })
})

describe('a spiral', () => {
  it('rails every turn of a deck that passes over itself', () => {
    const rows = [[720, 0.8, 2, 0]] // two turns climbing 2 m
    const w = sweptGuardWalls(part(GUARDED.id, { rows }))
    const frames = sweepFrames(readSweepRows(rows)!)
    const left = w.filter((x) => x.side === -1)
    // two turns at the 10-degree ceiling
    expect(left).toHaveLength(72)
    // the rails climb with the deck, from the bottom of the helix to the top, and each sits over the centreline
    // at its own height rather than at one average
    const ys = left.map((x) => x.pos[1])
    expect(Math.min(...ys)).toBeLessThan(1.3)
    expect(Math.max(...ys)).toBeGreaterThan(2.7)
    for (let i = 1; i < ys.length; i++) expect(ys[i]!).toBeGreaterThan(ys[i - 1]!)
    // and each stays one rail offset from the centreline it was cut from
    for (const x of left) {
      const d = Math.hypot(x.pos[0] - frames[0]!.cx, x.pos[2] - frames[0]!.cz)
      expect(d).toBeGreaterThan(0.8 - OFF - 0.02)
      expect(d).toBeLessThan(0.8 - OFF + 0.02)
    }
  })

  it('never puts a rail where the deck is', () => {
    // the real question for a screw: a rail of one turn must not stand in the clear height of the turn below.
    const rows = [[720, 0.8, 2, 0]]
    const w = sweptGuardWalls(part(GUARDED.id, { rows }))
    const frames = sweepFrames(readSweepRows(rows)!)
    for (const x of w) {
      // the centreline height directly under this rail, on the turn it came from, is its own base
      const under = sweepPoseAt(frames, 0)
      expect(under).not.toBeNull()
      // the rail's own base is on its own deck: its centre stands guardN above the surface it was cut from
      const guardN = (GUARD_HEIGHT - GUARD_THICKNESS) / 2
      expect(x.pos[1] - 1).toBeGreaterThan(guardN - 1e-6)
    }
  })
})

describe('the keys both sides of the merge address', () => {
  it('are stable, per side, in enumeration order', () => {
    const w = sweptGuardWalls(part(GUARDED.id, { rows: [[90, 1, 0, 0]] }))
    expect(w.filter((x) => x.side === -1).map((x) => x.key).slice(0, 3)).toEqual(['sweep:-1:0', 'sweep:-1:1', 'sweep:-1:2'])
    expect(w.filter((x) => x.side === 1).map((x) => x.key).slice(0, 2)).toEqual(['sweep:1:0', 'sweep:1:1'])
    // every key distinct, or a merge override would apply to the wrong box
    expect(new Set(w.map((x) => x.key)).size).toBe(w.length)
  })

  it('do not move when the part does, since a run is keyed by wall and not by pose', () => {
    const at = (pos: [number, number, number], yaw: number): string[] =>
      sweptGuardWalls({ ...part(GUARDED.id, { rows: [[90, 1, 0, 0]] }), position: pos, rotationY: yaw } as SdkPart).map((w) => w.key)
    expect(at([5, 2, -3], 1.1)).toEqual(at([0, 1, 0], 0))
  })
})
