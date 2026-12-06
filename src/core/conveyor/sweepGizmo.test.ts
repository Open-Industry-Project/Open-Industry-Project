import { beforeEach, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT } from '../parts/partPackage'
import type { PartPackage } from '../parts/partPackage'
import { clearPackages, registerPackage } from '../parts/partRegistry'
import type { SdkPart } from '../types'
import { resizeSweepRow, sweepGizmoOf, sweepHandlesOf, sweepHandleLocal, sweepHandleValue } from './sweepGizmo'
import { readSweepRows, sweepFrames, SWEEP_MAX_TURNS } from './sweepPath'

// The swept bed's gizmo: where each dot sits, what a drag there reads back, and the table it writes.
// Round-tripping is the property that matters - a dot put at a value must read that value back - because the dot
// the pointer grabs IS the reading, so any mismatch shows up as the shape jumping on the first move.

const WIDTH = 0.8
const PKG = {
  format: PACKAGE_FORMAT,
  id: 'swg.deck',
  name: 'deck',
  behavior: 'definePart({ step(){} })',
  conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed' },
  geometry: { kind: 'drawn', bounds: { length: 4, width: 4, top: 3 }, conveys: true },
  params: {
    rows: { type: 'numberList', arity: 4, default: [[2, 0, 0, 0]], handle: { kind: 'sweep', widthParam: 'width' } },
    width: { type: 'number', default: WIDTH, min: 0.2, max: 2 },
    speed: { type: 'number', default: 1 },
  },
} as unknown as PartPackage

const part = (rows: number[][], width = WIDTH): SdkPart =>
  ({ id: 'deck', type: 'part', packageId: PKG.id, position: [0, 1, 0], rotationY: 0, params: { rows, width } }) as unknown as SdkPart

const giz = (rows: number[][], width = WIDTH) => sweepGizmoOf(part(rows, width))!

beforeEach(() => {
  clearPackages()
  registerPackage(PKG)
})

describe('what the gizmo reads off a part', () => {
  it('refuses a part that is not a swept bed', () => {
    registerPackage({ ...PKG, id: 'swg.straight', conveyor: { bed: 'straight', surface: 'belt', speedParam: 'speed' } } as PartPackage)
    expect(sweepGizmoOf(part([[2, 0, 0, 0]]))).not.toBeNull()
    expect(sweepGizmoOf({ ...part([[2, 0, 0, 0]]), packageId: 'swg.straight' } as SdkPart)).toBeNull()
  })

  it('carries the declared table, not the resolved one, because a drag writes the declared table back', () => {
    // a curved row declares DEGREES; the resolved row is the plan arc that works out to
    const g = giz([[90, 1, 0.5, 0]])
    expect(g.declared).toEqual([[90, 1, 0.5, 0]])
    expect(g.frames[0]!.row.length).toBeCloseTo(Math.PI / 2, 9) // radius 1, a quarter turn
  })

  it('offers the width dot and a pair per row', () => {
    expect(sweepHandlesOf(giz([[2, 0, 0, 0]]))).toEqual([
      { sweep: 'width', row: 0 },
      { sweep: 'extent', row: 0 },
      { sweep: 'rise', row: 0 },
    ])
    expect(sweepHandlesOf(giz([[2, 0, 0, 0], [90, 1, 1, 0]]))).toHaveLength(5)
  })
})

describe('where the dots sit', () => {
  it('puts a row-extent dot on the centreline at that row s end', () => {
    const g = giz([[2, 0, 0, 0], [90, 1, 0, 0]])
    // row 0 runs 2 m along local +X from the origin
    expect(sweepHandleLocal(g, { sweep: 'extent', row: 0 })).toEqual({ x: 2, y: 0, z: 0 })
    // row 1 turns a quarter of a 1 m radius from there: its centre is (2, -1), its end (3, -1)
    const end = sweepHandleLocal(g, { sweep: 'extent', row: 1 })!
    expect(end.x).toBeCloseTo(3, 9)
    expect(end.z).toBeCloseTo(-1, 9)
  })

  it('puts it at the height the row has climbed to', () => {
    const g = giz([[4, 0, 1, 0], [4, 0, 0.5, 0]])
    expect(sweepHandleLocal(g, { sweep: 'extent', row: 0 })!.y).toBeCloseTo(1, 9)
    expect(sweepHandleLocal(g, { sweep: 'extent', row: 1 })!.y).toBeCloseTo(1.5, 9)
  })

  it('stands a rise dot outside the deck, clear of the extent dot', () => {
    const g = giz([[2, 0, 0.4, 0]])
    const ext = sweepHandleLocal(g, { sweep: 'extent', row: 0 })!
    const rise = sweepHandleLocal(g, { sweep: 'rise', row: 0 })!
    expect(rise.y).toBeCloseTo(ext.y, 9) // the same height: a rise dot reads the height the row reaches
    const apart = Math.hypot(rise.x - ext.x, rise.z - ext.z)
    expect(apart).toBeGreaterThan(WIDTH / 2) // past the deck edge
  })

  it('puts the width dot on the outer edge halfway along', () => {
    const g = giz([[90, 1, 0, 0]])
    const frames = sweepFrames(readSweepRows([[90, 1, 0, 0]])!)
    const w = sweepHandleLocal(g, { sweep: 'width', row: 0 })!
    // the outer edge of a positive-radius turn is a half width further from the centre than the centreline
    const d = Math.hypot(w.x - frames[0]!.cx, w.z - frames[0]!.cz)
    expect(d).toBeCloseTo(1 + WIDTH / 2, 9)
  })

  it('answers null for a row the deck does not have', () => {
    const g = giz([[2, 0, 0, 0]])
    expect(sweepHandleLocal(g, { sweep: 'extent', row: 3 })).toBeNull()
    expect(sweepHandleLocal(g, { sweep: 'rise', row: 3 })).toBeNull()
  })
})

describe('what a drag reads back', () => {
  // The round trip: place the dot for a value, read the value back off that point. Done through the public pair
  // rather than by re-deriving the arithmetic, so a sign error in either shows up here.
  const roundTrip = (rows: number[][], h: Parameters<typeof sweepHandleValue>[1]): number => {
    const g = giz(rows)
    const l = sweepHandleLocal(g, h)!
    return sweepHandleValue(g, h, l.x, l.z)!
  }

  it('reads a straight row s extent back in metres', () => {
    expect(roundTrip([[2.5, 0, 0, 0]], { sweep: 'extent', row: 0 })).toBeCloseTo(2.5, 6)
  })

  it('reads a curved row s extent back in degrees', () => {
    for (const deg of [30, 90, 180, 270]) {
      expect(roundTrip([[deg, 0.8, 0, 0]], { sweep: 'extent', row: 0 })).toBeCloseTo(deg, 4)
    }
  })

  it('reads a row that turns more than once back as all of its turning', () => {
    // the point on a three-turn spiral's end is also the point a one-turn spiral ends at, so without unwrapping
    // against the turn the row already has, grabbing the dot would read 360 and collapse the helix
    expect(roundTrip([[1080, 0.8, 3, 0]], { sweep: 'extent', row: 0 })).toBeCloseTo(1080, 3)
    expect(roundTrip([[900, 0.5, 2, 0]], { sweep: 'extent', row: 0 })).toBeCloseTo(900, 3)
  })

  it('reads a negative-radius row back as positive degrees, since the radius carries the direction', () => {
    expect(roundTrip([[120, -0.7, 0, 0]], { sweep: 'extent', row: 0 })).toBeCloseTo(120, 4)
  })

  it('reads a later row s extent in its own frame, not the whole sweep s', () => {
    expect(roundTrip([[1, 0, 0, 0], [90, 1, 0, 0], [45, 0.6, 0, 0]], { sweep: 'extent', row: 2 })).toBeCloseTo(45, 4)
  })

  it('reads the width back off its own dot', () => {
    const g = giz([[90, 1, 0, 0]], 1.2)
    const l = sweepHandleLocal(g, { sweep: 'width', row: 0 })!
    expect(sweepHandleValue(g, { sweep: 'width', row: 0 }, l.x, l.z)).toBeCloseTo(1.2, 6)
  })

  it('keeps a drag past the start of a row from deleting it', () => {
    const g = giz([[2, 0, 0, 0]])
    // dragged back behind the row's own origin
    expect(sweepHandleValue(g, { sweep: 'extent', row: 0 }, -5, 0)).toBeGreaterThan(0)
    const c = giz([[90, 1, 0, 0]])
    expect(sweepHandleValue(c, { sweep: 'extent', row: 0 }, c.frames[0]!.start.x, c.frames[0]!.start.z)).toBeGreaterThan(0)
  })

  it('has nothing to say about the rise dot, which drags a vertical line instead', () => {
    expect(sweepHandleValue(giz([[2, 0, 1, 0]]), { sweep: 'rise', row: 0 }, 0, 0)).toBeNull()
  })
})

describe('the table a drag writes', () => {
  it('writes one row s extent and leaves every other cell alone', () => {
    const g = giz([[2, 0, 0.5, 0], [90, 1, 1, 0]])
    const w = resizeSweepRow(g, { sweep: 'extent', row: 1 }, 135)!
    expect(w.rows).toEqual([[2, 0, 0.5, 0], [135, 1, 1, 0]])
  })

  it('writes one row s rise, negative to descend', () => {
    const g = giz([[90, 1, 1, 0]])
    expect(resizeSweepRow(g, { sweep: 'rise', row: 0 }, -0.75)!.rows).toEqual([[90, 1, -0.75, 0]])
  })

  it('writes the width param, under its declared name', () => {
    const g = giz([[2, 0, 0, 0]])
    expect(resizeSweepRow(g, { sweep: 'width', row: 0 }, 1.1)).toEqual({ width: 1.1 })
  })

  it('never writes a row short enough to lose its own dot', () => {
    const straight = giz([[2, 0, 0, 0]])
    expect((resizeSweepRow(straight, { sweep: 'extent', row: 0 }, 0)!.rows as number[][])[0]![0]).toBeGreaterThan(0)
    const curved = giz([[90, 1, 0, 0]])
    expect((resizeSweepRow(curved, { sweep: 'extent', row: 0 }, -20)!.rows as number[][])[0]![0]).toBeGreaterThan(0)
  })

  it('refuses a drag past the total-turn cap rather than writing a deck that will not build', () => {
    const g = giz([[360, 0.8, 1, 0]])
    expect(resizeSweepRow(g, { sweep: 'extent', row: 0 }, SWEEP_MAX_TURNS * 360 - 360)).not.toBeNull()
    expect(resizeSweepRow(g, { sweep: 'extent', row: 0 }, SWEEP_MAX_TURNS * 360 + 360)).toBeNull()
  })

  it('refuses a non-finite drag and a width of zero', () => {
    const g = giz([[2, 0, 0, 0]])
    expect(resizeSweepRow(g, { sweep: 'extent', row: 0 }, Number.NaN)).toBeNull()
    expect(resizeSweepRow(g, { sweep: 'width', row: 0 }, 0)).toBeNull()
  })

  it('writes a table the bed will accept, every time', () => {
    // the write path's whole job: whatever it returns must still read back as rows, or the deck goes unbuilt
    const g = giz([[2, 0, 0.5, 0], [720, 0.6, 2, 0]])
    for (const h of sweepHandlesOf(g)) {
      for (const v of [-1000, -1, 0, 0.001, 1, 45, 1080, 1e6]) {
        const w = resizeSweepRow(g, h, v)
        if (!w) continue
        if (h.sweep === 'width') {
          expect(typeof w.width).toBe('number')
          continue
        }
        expect(readSweepRows(w.rows), `${h.sweep} row ${h.row} at ${v} wrote a table the bed refuses`).not.toBeNull()
      }
    }
  })
})
