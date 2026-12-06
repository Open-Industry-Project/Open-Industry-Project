import { afterEach, describe, expect, it } from 'vitest'
import { collisionProxy, conveyorDeckSubs } from '../geometry/collisionShapes'
import { clearPackages, registerPackage } from '../parts/partRegistry'
import type { PartPackage } from '../parts/partPackage'
import { PACKAGE_FORMAT } from '../parts/partPackage'
import type { SdkPart } from '../types'
import { bedOf, bedView } from './conveyorBeds'
import { conveyingSurfaceAt, conveyorSurfaceVelocity } from './conveyorSurface'

const TWO_PI = Math.PI * 2
// 3 turns at a 0.8 m centreline, 3 m of rise: the shape a spiral conveyor is. A curved row declares its turn in
// degrees, so three turns is 1080 and the plan arc it covers is the host's to work out.
const SPIRAL_ROW = [1080, 0.8, 3, 0]
const GRADE = 3 / (3 * TWO_PI * 0.8)

// a swept deck: a `sweep` handle on its rows numberList, drawn geometry that conveys
function sweepPkg(): PartPackage {
  return {
    format: PACKAGE_FORMAT,
    id: 'acme.sweep',
    name: 'Acme Sweep',
    conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed' },
    params: {
      rows: { type: 'numberList', arity: 4, default: [SPIRAL_ROW], handle: { kind: 'sweep', widthParam: 'width' } },
      width: { type: 'number', default: 0.6 },
      speed: { type: 'number', default: 1 },
    },
    behavior: 'definePart({ step(){} })',
    geometry: { kind: 'drawn', bounds: { length: 2.2, width: 2.2, top: 3 }, conveys: true },
  } as unknown as PartPackage
}

function swept(rows: number[][], speed = 1, position: [number, number, number] = [0, 0, 0], rotationY = 0): SdkPart {
  return { id: 's', type: 'part', packageId: 'acme.sweep', position, rotationY, params: { rows, width: 0.6, speed } } as unknown as SdkPart
}
const spiral = (speed = 1, position: [number, number, number] = [0, 0, 0], rotationY = 0): SdkPart =>
  swept([SPIRAL_ROW], speed, position, rotationY)

describe('the sweep bed', () => {
  afterEach(() => clearPackages())

  it('reads its rows, and refuses a row it cannot honour', () => {
    registerPackage(sweepPkg())
    const v = bedView(spiral(), 'sweep')
    expect(v?.rows).toEqual([{ length: 3 * TWO_PI * 0.8, radius: 0.8, rise: 3 }]) // resolved to its plan arc
    expect(v?.width).toBe(0.6)
    expect(v?.frames.length).toBe(1)
    // bank is reserved: a row that declares one is refused rather than silently flattened
    expect(bedOf(swept([[2, 0, 0, 5]]))).toBeNull()
    expect(bedOf(swept([[0, 0.8, 1, 0]]))).toBeNull() // a row of no extent
    expect(bedOf(swept([]))).toBeNull()
  })

  it('its ends are the first row\'s tail and the last row\'s head, at the height the rows gained', () => {
    registerPackage(sweepPkg())
    const ends = bedOf(spiral())!.localEnds(spiral())
    const front = ends.find((e) => e.end === 'front')!
    const back = ends.find((e) => e.end === 'back')!
    expect([back.x, back.z]).toEqual([0, 0])
    expect(back.y).toBeUndefined()
    expect(back.outX).toBeCloseTo(-1, 9)
    expect(back.outZ).toBeCloseTo(0, 9)
    // three whole turns put the discharge over the infeed, 3 m up, facing the way it came in
    expect(front.x).toBeCloseTo(0, 9)
    expect(front.z).toBeCloseTo(0, 9)
    expect(front.y).toBeCloseTo(3, 9)
    expect(front.outX).toBeCloseTo(1, 9)
    expect(front.faceWidth).toBe(0.6)
  })

  it('a ramp out of a curve leaves facing its own way, not the part\'s', () => {
    registerPackage(sweepPkg())
    const part = swept([[90, 1, 0, 0], [2, 0, 0.5, 0]])
    const ends = bedOf(part)!.localEnds(part)
    const front = ends.find((e) => e.end === 'front')!
    // a quarter turn then 2 m: the head is 1 m along +X and 3 m along -Z, pointing -Z, half a metre up
    expect(front.x).toBeCloseTo(1, 9)
    expect(front.z).toBeCloseTo(-3, 9)
    expect(front.y).toBeCloseTo(0.5, 9)
    expect(front.outX).toBeCloseTo(0, 9)
    expect(front.outZ).toBeCloseTo(-1, 9)
  })
})

describe('the sweep bed where it passes over itself', () => {
  afterEach(() => clearPackages())
  // a quarter turn round from the infeed: local (0.8, -0.8), under all three turns
  const X = 0.8
  const Z = -0.8

  it('answers with the lowest turn where the caller has no height to go by', () => {
    registerPackage(sweepPkg())
    expect(conveyingSurfaceAt(spiral(1, [0, 1, 0]), X, Z)!.y).toBeCloseTo(1.25, 9)
  })

  it('answers with the turn nearest the height the caller means', () => {
    registerPackage(sweepPkg())
    const part = spiral(1, [0, 1, 0])
    // the deck is at 1.25 / 2.25 / 3.25 with the part at 1 m: a box just above each finds its own
    expect(conveyingSurfaceAt(part, X, Z, 1.3)!.y).toBeCloseTo(1.25, 9)
    expect(conveyingSurfaceAt(part, X, Z, 2.4)!.y).toBeCloseTo(2.25, 9)
    expect(conveyingSurfaceAt(part, X, Z, 99)!.y).toBeCloseTo(3.25, 9)
  })

  it('leans the surface normal back by the row\'s grade, so a reader knows the deck is not level', () => {
    registerPackage(sweepPkg())
    const n = conveyingSurfaceAt(spiral(), X, Z)!.normal
    const k = 1 / Math.hypot(1, GRADE)
    expect(n[1]).toBeCloseTo(k, 9)
    // travel there is local -Z, so the normal leans back toward +Z
    expect(n[0]).toBeCloseTo(0, 9)
    expect(n[2]).toBeCloseTo(GRADE * k, 9)
    expect(Math.hypot(n[0], n[1], n[2])).toBeCloseTo(1, 9)
  })

  it('carries cargo round the turn under it, and spends the rest of the belt speed climbing', () => {
    registerPackage(sweepPkg())
    const v = conveyorSurfaceVelocity(spiral(1.5), X, Z)!
    const along = 1 / Math.hypot(1, GRADE)
    // the plan carry is the belt speed short by the slope: on the centreline, omega x 0.8
    expect(Math.hypot(v.vx, v.vz)).toBeCloseTo(1.5 * along, 9)
    expect(Math.hypot(v.vx, v.vz)).toBeLessThan(1.5)
    // at local (0.8, -0.8) the travel is -Z
    expect(v.vx).toBeCloseTo(0, 9)
    expect(v.vz).toBeCloseTo(-1.5 * along, 9)
  })

  it('a yawed part turns about its own column, not the scene origin', () => {
    registerPackage(sweepPkg())
    // yawed a quarter turn and moved: local (0.8, -0.8) lands at world (4 - 0.8, -1 - 0.8)
    const part = spiral(1.5, [4, 0, -1], Math.PI / 2)
    const v = conveyorSurfaceVelocity(part, 4 - 0.8, -1 - 0.8)!
    const along = 1 / Math.hypot(1, GRADE)
    // local -Z yawed a quarter turn is world -X
    expect(v.vx).toBeCloseTo(-1.5 * along, 9)
    expect(v.vz).toBeCloseTo(0, 9)
  })

  it('a point off the deck is over no surface, inside or outside the ring', () => {
    registerPackage(sweepPkg())
    expect(conveyingSurfaceAt(spiral(), 0, -0.8)).toBeNull() // the column at the centre
    expect(conveyingSurfaceAt(spiral(), 0, 0.4)).toBeNull() // past the outer edge
  })
})

describe('a swept deck as a solid', () => {
  afterEach(() => clearPackages())

  it('its footprint is the plan box of its rows, topped above the last one', () => {
    registerPackage(sweepPkg())
    const fp = bedOf(spiral())!.footprint(spiral())
    // the ring runs from -1.1 to +1.1 in x about the column at z = -0.8, so from -1.9 to +0.3 in z
    expect(fp.hx).toBeCloseTo(1.1, 2)
    expect(fp.cx ?? 0).toBeCloseTo(0, 2)
    expect(fp.hz).toBeCloseTo(1.1, 2)
    expect(fp.cz ?? 0).toBeCloseTo(-0.8, 2)
    expect(fp.y1).toBeCloseTo(3.05, 9) // above the discharge, not above the infeed
    expect(bedOf(spiral())!.reach()).toBeCloseTo(0.8 + 0.8 + 0.3, 9)
  })

  it('a quarter turn keeps its corner of the plan rather than taking the whole circle', () => {
    registerPackage(sweepPkg())
    const part = swept([[90, 1, 0, 0]])
    const fp = bedOf(part)!.footprint(part)
    // the turn covers x in [-0.3, 1.3] and z in [-1.3, 0.3], not the full ±1.3 both ways
    expect(fp.hx).toBeCloseTo(0.8, 2)
    expect(fp.hz).toBeCloseTo(0.8, 2)
  })

  it('the editor proxy is the deck itself, stepped coarsely, not a lid over every turn', () => {
    registerPackage(sweepPkg())
    const deck = conveyorDeckSubs(spiral())
    const proxy = collisionProxy(spiral())
    expect(deck.length).toBe(108) // 3 turns at the 10 degree limit
    expect(proxy.length).toBe(36) // the same deck at 30
    // the proxy is the deck, so a ray down the column's own height finds nothing at the top of the climb
    const tops = proxy.flatMap((s) => s.hull!.map((p) => p.y))
    expect(Math.max(...tops)).toBeCloseTo(3, 9)
    expect(Math.min(...tops)).toBeCloseTo(-0.15, 9)
  })

  it('a whole spiral drives from one entry, so it holds one facet slot', () => {
    registerPackage(sweepPkg())
    const deck = conveyorDeckSubs(spiral(1.5))
    const entries = new Set(deck.map((s) => s.entry))
    expect(entries.size).toBe(1)
    const e = [...entries][0]!
    expect(e.kind).toBe('arc')
    if (e.kind !== 'arc') throw new Error('arc')
    // the column is one radius off the infeed, across the travel
    expect(e.cx).toBeCloseTo(0, 9)
    expect(e.cz).toBeCloseTo(-0.8, 9)
    expect(Math.hypot(e.omega * 0.8, e.omega * e.rise!)).toBeCloseTo(1.5, 9)
  })
})
