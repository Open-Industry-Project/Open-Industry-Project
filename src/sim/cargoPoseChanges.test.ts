import { describe, expect, it } from 'vitest'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { CargoPoseChanges } from './cargoPoseChanges'
import initContacts from './contactModule'
import { RigidWorld } from './rigidWorld'

async function sampleBodies(sizes: readonly number[]) {
  const world = new RigidWorld(await initContacts())
  const ids = sizes.map((_, i) => world.add({
    kind: 'dynamic', shape: [{ kind: 'box', half: [.2, .2, .2] }],
    mass: 1, position: [i, 1, 0], rotation: [0, 0, 0, 1], friction: .6,
  }).id)
  const n = sizes.reduce((a, b) => a + b, 0)
  const boxes: { key: number; local: { p: Vec3; q: Quat } | null }[] = []
  const poses = new Float32Array(n * 7)
  const changed = new Uint32Array(n + 1)
  const changes = new CargoPoseChanges()
  function read(layout?: readonly number[]) {
    if (layout) {
      boxes.length = 0
      layout.forEach((size, i) => {
        for (let j = 0; j < size; j++) {
          boxes.push({ key: ids[i]!, local: size > 1 ? { p: [j, 0, 0], q: [0, 0, 0, 1] } : null })
        }
      })
      expect(boxes).toHaveLength(n)
    }
    const count = world.sample(boxes, !!layout, poses, changed)
    changes.update(n, !!layout, changed, count)
  }
  read(sizes)
  return { changes, world, ids, read, poses, changed }
}

describe('cargo snapshot changes', () => {
  it('expands a rotating unit to every member and keeps row order', async ({ onTestFinished }) => {
    const { changes, world, ids, read, poses, changed } = await sampleBodies([1, 3, 1, 1])
    onTestFinished(() => world.dispose())
    expect(changes.full).toBe(true)
    read()
    expect(changes.full).toBe(false)
    expect(changes.length).toBe(0)
    world.place(ids[1]!, [1, 1, 0], [0, .5, 0, Math.sqrt(.75)])
    world.place(ids[3]!, [4, 1, 0], null)
    read()
    expect(changes.rows).toBe(changed)
    expect([...changes.rows.slice(0, changes.length)]).toEqual([1, 2, 3, 5])
    expect(poses[3 * 7]).toBeCloseTo(2, 6)
    expect(poses[3 * 7 + 2]).toBeCloseTo(-Math.sqrt(3), 6)
    expect(world.motionColumns(6).positions[3 * 3 + 2]).toBe(poses[3 * 7 + 2])
    read()
    expect(changes.length).toBe(0)
    read([1, 1, 3, 1])
    expect(changes.full).toBe(true)
    expect(poses[3 * 7]).toBe(3)
    expect(poses[3 * 7 + 2]).toBe(0)
  })

  it('borrows the native indices for partial and dense updates across rebinds', () => {
    const changes = new CargoPoseChanges()
    const native = new Uint32Array([1, 2])
    changes.update(32, true, native, 0)
    changes.update(32, false, native, 2)
    expect(changes.rows).toBe(native)
    expect(changes.length).toBe(2)
    const moving = Uint32Array.from({ length: 32 }, (_, i) => i)
    changes.update(32, false, moving, 16)
    expect(changes.length).toBe(16)
    changes.update(32, false, moving, 17)
    expect(changes.full).toBe(true)
    expect(changes.length).toBe(0)
    const local = changes.since(changes.revision - 1)!
    expect(local.rows).toBe(moving)
    expect(local.length).toBe(17)
    expect(local.full).toBe(false)
    expect(changes.since(changes.revision - 2)).toBeUndefined()
    changes.update(32, true, moving, 32)
    expect(changes.since(changes.revision - 1)).toBeUndefined()
  })

  it('shares a moving stack with every reader even when it exceeds one eighth of the scene', async ({ onTestFinished }) => {
    const { changes, world, ids, read } = await sampleBodies([24, ...Array<number>(72).fill(1)])
    onTestFinished(() => world.dispose())
    for (const i of [0, 3]) world.place(ids[i]!, [i, 2, 0], null)
    read()
    expect(changes.full).toBe(false)
    expect([...changes.rows.slice(0, changes.length)]).toEqual([...Array.from({ length: 24 }, (_, i) => i), 26])
  })

  it('keeps changed unit rows when a recording needs a full frame', async ({ onTestFinished }) => {
    const { changes, world, ids, read, changed } = await sampleBodies([10, 4, 10, 6])
    onTestFinished(() => world.dispose())
    for (const i of [0, 2]) world.place(ids[i]!, [i, 2, 0], null)
    read()
    expect(changes.full).toBe(true)
    expect(changes.length).toBe(0)
    const local = changes.since(changes.revision - 1)!
    expect(local.rows).toBe(changed)
    expect([...local.rows.slice(0, local.length)]).toEqual(Array.from({ length: 20 }, (_, i) => i < 10 ? i : i + 4))
    ids.forEach((id, i) => world.place(id, [i, 3, 0], null))
    read()
    expect(changes.local.full).toBe(true)
    read()
    expect(changes.local.length).toBe(0)
    expect(changes.local.full).toBe(false)
  })

  it('keeps the entire new snapshot when movement switches to a full scan', async ({ onTestFinished }) => {
    const { changes, world, ids, read } = await sampleBodies(Array<number>(128).fill(1))
    onTestFinished(() => world.dispose())
    ids.forEach((id, i) => world.place(id, [i, 2, 0], null))
    read()
    expect(changes.full).toBe(true)
    read()
    expect(changes.full).toBe(false)
    expect(changes.length).toBe(0)
    world.place(ids[127]!, [127, 2, 0], [0, .5, 0, Math.sqrt(.75)])
    read()
    expect(changes.length).toBe(1)
    expect(changes.rows[0]).toBe(127)
  })
})
