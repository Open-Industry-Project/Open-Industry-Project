import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { SCENE_VERSION } from '../core/types'
import { FACET_STRIDE, syncFacet } from './conveyorContacts'
import { physicsCapacity } from './physicsStep'
import { SimWorld } from './world'

const contacts = await initContacts()

it('updates every slot sharing a command and stops writing a slot when another deck takes it', () => {
  const world = new SimWorld(contacts, { version: SCENE_VERSION, parts: [] })
  try {
    const facets = world['facets']
    expect(facets['facetTable']).toBeNull()
    const drive = { kind: 'linear' as const, vx: 1, vy: 0, vz: 0 }
    const copy = { ...drive, vx: 2 }
    const replacement = { ...drive, vx: 3 }
    for (let i = 0; i < 3; i++) world.spawnBoxAt(i, 1, 0, 0.1, 0.1, 0.1)
    const boxes = world['boxes']
    facets.register(boxes[0]!.body, 1, [drive])
    facets.register(boxes[1]!.body, 2, [drive, copy])
    const table = facets['facetTable']!
    const speeds = () => [table[1], table[FACET_STRIDE + 1], table[2 * FACET_STRIDE + 1]]
    drive.vx = 4
    copy.vx = 5
    facets.syncPart({ entry: drive, copyDecks: [{ entries: [copy] }] })
    expect(speeds()).toEqual([4, 4, 5])

    facets.release(1)
    facets.register(boxes[2]!.body, 3, [replacement])
    drive.vx = 6
    facets.syncPart({ conveyorEntries: [drive] })
    expect(speeds()).toEqual([3, 6, 5])
    facets.release(2)
    drive.vx = 7
    facets.syncPart({ entry: drive })
    expect(speeds()).toEqual([3, 6, 5])
  } finally {
    world.dispose()
  }
})

it('writes inclined and shared linear slots without touching released slots or friction', () => {
  const world = new SimWorld(contacts, { version: SCENE_VERSION, parts: [] })
  try {
    const facets = world['facets']
    const flat = { kind: 'linear' as const, vx: 0, vy: 0, vz: 0, friction: 0.35 }
    const slope = { ...flat, tan: { x: 0.8, y: 0.6 } }
    for (let i = 0; i < 3; i++) world.spawnBoxAt(i, 1, 0, 0.1, 0.1, 0.1)
    const boxes = world['boxes']
    facets.register(boxes[0]!.body, 1, [flat, slope])
    facets.register(boxes[1]!.body, 2, [flat])
    const table = facets['facetTable']!
    const velocity = (slot: number) => Array.from(table.subarray(slot * FACET_STRIDE + 1, slot * FACET_STRIDE + 4))
    const binding = facets.bindLinear({ conveyorEntries: [flat, slope] })!
    expect([...binding.angles]).toEqual([0.8, 0.6, 0])
    binding.publish(Float64Array.of(1, 0, 2, 0, 1.2, 1.6), 0, 3)
    expect(velocity(0)).toEqual([1, 0, 2])
    expect(velocity(1)).toEqual([0, 1.2, 1.6])
    expect(velocity(2)).toEqual(velocity(0))
    expect(table[13]).toBe(0.35)
    facets.release(1)
    facets.register(boxes[2]!.body, 3, [{ ...flat, vx: 4, vz: 2 }])
    binding.publish(Float64Array.of(-1, 0, -2, 0, -1.2, -1.6), 0, 3)
    expect(velocity(0)).toEqual([4, 0, 2])
    expect(velocity(2)).toEqual([-1, 0, -2])
  } finally {
    world.dispose()
  }
})

it('sizes the initial drive table to the scene and bounds allocations for large scenes', () => {
  expect(physicsCapacity(0).facets).toBe(64)
  expect(physicsCapacity(2500)).toEqual({ bodies: 10240, facets: 2500 })
  for (const [parts, boxes] of [[5000, 1000], [10000, 1000], [25000, 5000]] as const) {
    const capacity = physicsCapacity(parts + boxes)
    expect(capacity.bodies).toBeGreaterThanOrEqual(42 * (parts / 20) + boxes + 1)
    expect(capacity.facets).toBeGreaterThanOrEqual(parts / 2)
  }
  expect(physicsCapacity(1000000)).toEqual({ bodies: 61440, facets: 16384 })
})

// The facet table's free blocks are reused first-fit (conveyorFacets.ts), so one slot can hold a linear facet for
// one part and, once that part is released, an arc facet for the next. The native listener adds an arc facet's
// linear slots to its turn, so an arc facet must write those slots rather
// than leave the last occupant's surface velocity in them.
describe('syncFacet leaves no stale velocity in a reused slot', () => {
  const S = FACET_STRIDE // slot 1, so a wrong offset lands on slot 0 and fails

  it('an arc facet written over a linear one clears the carry', () => {
    const t = new Float64Array(2 * FACET_STRIDE)
    const table = { values: t, writes: new Uint8Array(2) }
    const linear: ConveyorEntry = { kind: 'linear', vx: 1.5, vy: -0.25, vz: 0.75 }
    syncFacet(table, linear, 1)
    expect([t[S + 1], t[S + 2], t[S + 3]]).toEqual([1.5, -0.25, 0.75])

    const arc: ConveyorEntry = { kind: 'arc', cx: 2, cz: 3, omega: 0.5 }
    syncFacet(table, arc, 1)
    expect(t[S]).toBe(2)
    expect([t[S + 4], t[S + 5], t[S + 6]]).toEqual([0.5, 2, 3])
    // without these the curve carries the released conveyor's velocity on top of its own turn
    expect([t[S + 1], t[S + 2], t[S + 3]]).toEqual([0, 0, 0])
  })

  it("an arc facet's climb is the one linear slot it carries", () => {
    const t = new Float64Array(2 * FACET_STRIDE)
    const table = { values: t, writes: new Uint8Array(2) }
    // a quarter metre of rise per radian, turning at 2 rad/s: half a metre a second up
    syncFacet(table, { kind: 'arc', cx: 0, cz: 0, omega: 2, rise: 0.25 }, 1)
    expect(t[S + 2]).toBeCloseTo(0.5, 12)
    expect([t[S + 1], t[S + 3]]).toEqual([0, 0]) // the turn already has the horizontal motion
  })

  it('a linear facet written over an arc one sets its own carry', () => {
    const t = new Float64Array(2 * FACET_STRIDE)
    const table = { values: t, writes: new Uint8Array(2) }
    syncFacet(table, { kind: 'arc', cx: 2, cz: 3, omega: 0.5 }, 1)
    syncFacet(table, { kind: 'linear', vx: 0.4, vy: 0, vz: -0.2 }, 1)
    expect(t[S]).toBe(1)
    expect([t[S + 1], t[S + 2], t[S + 3]]).toEqual([0.4, 0, -0.2])
  })
})
