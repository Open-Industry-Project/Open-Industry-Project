import initJolt from 'jolt-physics'
import { expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import { FACET_STRIDE } from './conveyorContacts'
import { physicsCapacity } from './physicsStep'
import { SimWorld } from './world'

const jolt = await initJolt()

it('updates every slot sharing a command and stops writing a slot when another deck takes it', () => {
  const world = new SimWorld(jolt, { version: SCENE_VERSION, parts: [] })
  try {
    const facets = world['facets']
    const table = facets['facetTable']!
    const speeds = () => [table[1], table[FACET_STRIDE + 1], table[2 * FACET_STRIDE + 1]]
    const drive = { kind: 'linear' as const, vx: 1, vy: 0, vz: 0 }
    const copy = { ...drive, vx: 2 }
    const replacement = { ...drive, vx: 3 }
    for (let i = 0; i < 3; i++) world.spawnBoxAt(i, 1, 0, 0.1, 0.1, 0.1)
    const boxes = world['boxes']
    facets.register(boxes[0]!.body, 1, [drive])
    facets.register(boxes[1]!.body, 2, [drive, copy])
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

it('keeps small worlds at their defaults and bounds allocations for large scenes', () => {
  const defaults = { mMaxBodies: 10240, mMaxContactConstraints: 10240 }
  expect(physicsCapacity(2500, defaults)).toEqual({ bodies: 10240, contacts: 10240, facets: 4096 })
  for (const [parts, boxes] of [[5000, 1000], [10000, 1000], [25000, 5000]] as const) {
    const capacity = physicsCapacity(parts + boxes, defaults)
    expect(capacity.bodies).toBeGreaterThanOrEqual(42 * (parts / 20) + boxes + 1)
    expect(capacity.facets).toBeGreaterThanOrEqual(parts / 2)
  }
  expect(physicsCapacity(1000000, defaults)).toEqual({ bodies: 61440, contacts: 32768, facets: 16384 })
})
