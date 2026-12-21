import { describe, expect, it } from 'vitest'
import initContacts from './contactModule'
import type { ConveyorFacets } from './conveyorFacets'
import { InvalidBody, RigidWorld, type BodySpec } from './rigidWorld'
import { NativeGrid } from './nativeGrid'
import { PartBodies } from './partBodies'

const box: BodySpec = {
  kind: 'dynamic', shape: [{ kind: 'box', half: [0.2, 0.2, 0.2] }], mass: 1,
  position: [0, 0.4, 0], rotation: [0, 0, 0, 1], friction: 0.6,
}

function addDeck(w: RigidWorld) {
  const belt = w.add({ ...box, kind: 'fixed', position: [0, -0.05, 0], shape: [{ kind: 'box', half: [4, 0.05, 1] }] })
  const table = w.reserveDrives(1)
  table[1] = table[8] = 1
  w.deck(belt.id, 0, 1)
  return belt
}

it('keeps pending drive edits across memory growth without signalling untouched drives', async () => {
  const module = await initContacts()
  const w = new RigidWorld(module)
  try {
    w.reserveDrives(4)
    expect([...w.drives.writes]).toEqual([1, 1, 1, 1])
    w.step(1 / 60)
    w.editDrive(2)[1] = 1.25
    const old = w.drives
    module.memory.grow(1)
    expect(w.drives).not.toBe(old)
    expect([...w.drives.writes]).toEqual([0, 0, 1, 0])
    expect(w.editDrive(2)[1]).toBe(1.25)
    w.step(1 / 60)
    expect([...w.drives.writes]).toEqual([0, 0, 0, 0])
    const saved = w.checkpoint()
    try {
      w.reserveDrives(1)
      saved.restore(w)
      expect([...w.drives.writes]).toEqual([0, 0, 0, 0])
      expect(w.editDrive(2)[1]).toBe(1.25)
    } finally { saved.dispose() }
  } finally { w.dispose() }
})

it('refits rigid and joined query cells directly from solver changes', async () => {
  const module = await initContacts()
  let copies = 0
  const w = new RigidWorld({
    ...module,
    scratch(world, count) { copies++; return module.scratch(world, count) },
  })
  try {
    const first = w.add(box)
    const second = w.add({ ...box, position: [2, .4, 0] })
    const boxes = [{ key: first.id, local: null }, { key: second.id, local: null }]
    const poses = new Float32Array(14)
    const rows = new Uint32Array(3)
    w.sample(boxes, true, poses, rows)
    const grid = new NativeGrid(w)
    const at = (x: number) => {
      const n = grid.query(x, 0, x, 0)
      return [...grid.rows.subarray(0, n)]
    }
    grid.update(2, 1, undefined)
    expect(at(2)).toEqual([1])
    w.place(second.id, [6, .4, 0], null)
    expect(w.sample(boxes, false, poses, rows)).toBe(1)
    w.motionColumns(2)
    module.memory.grow(1)
    copies = 0
    const change = { revision: 2, rows, length: 1, full: false }
    grid.update(2, 2, change)
    expect(at(2)).toEqual([])
    expect(at(6)).toEqual([1])
    expect(copies).toBe(0)

    w.sample([{ key: first.id, local: { p: [8, 0, 0], q: [0, 0, 0, 1] } }, boxes[1]!], true, poses, rows)
    grid.update(2, 3, undefined)
    expect(at(0)).toEqual([])
    expect(at(8)).toEqual([0])
    expect(at(6)).toEqual([1])
    w.place(first.id, [4, .4, 0], null)
    expect(w.sample(boxes, false, poses, rows)).toBe(1)
    poses[0] = -17
    module.memory.grow(1)
    copies = 0
    grid.update(2, 4, { ...change, revision: 4 })
    expect(at(8)).toEqual([])
    expect(at(12)).toEqual([0])
    expect(at(-17)).toEqual([])
    expect(at(6)).toEqual([1])
    expect(copies).toBe(0)
  } finally { w.dispose() }
})

it('keeps moving contacts and velocities when a branch reverses independently', async () => {
  const module = await initContacts()
  const w = new RigidWorld(module)
  const belt = addDeck(w)
  const moving = w.add(box)
  const boxes = [{ key: moving.id, local: null }]
  const pose = new Float32Array(7)
  const changes = new Uint32Array(2)
  expect(w.sample(boxes, true, pose, changes)).toBe(1)
  expect(w.sample(boxes, false, pose, changes)).toBe(0)
  for (let i = 0; i < 70; ++i) expect(w.step(1 / 120)).toBe(0)
  expect(w.touching(belt.id, moving.id)).toBe(true)
  expect(moving.linear[0]).toBeGreaterThan(0.95)
  expect(w.sample(boxes, false, pose, changes)).toBe(1)
  expect([...pose]).toEqual([...moving.position, ...moving.rotation])
  const branch = new RigidWorld(module)
  addDeck(branch)
  const other = branch.add(box)
  const saved = w.checkpoint()
  saved.restore(branch)
  for (let i = 0; i < 60; i++) {
    w.step(1/120)
    branch.step(1/120)
    expect(other.position).toEqual(moving.position)
    expect(other.rotation).toEqual(moving.rotation)
  }
  branch.editDrive(0)[1] = -1
  for (let i = 0; i < 60; ++i) branch.step(1/120)
  expect(other.linear[0]).toBeLessThan(-0.95)
  expect(moving.linear[0]).toBeGreaterThan(0.95)
  saved.dispose()
  branch.dispose()
  w.dispose()
})

it('keeps identities and updates rays and overlaps across a live body replacement', async () => {
  const w = new RigidWorld(await initContacts())
  const belt = addDeck(w)
  const original = w.add(box)
  const first = w.ray([0, 2, 0], [0, -1, 0], 3)
  expect(first?.id).toBe(original.id)
  expect(first?.distance).toBeCloseTo(1.4)
  expect(w.ray([0, 2, 0], [0, -1, 0], 3, [original.id])?.id).toBe(belt.id)
  w.remove(original)
  const latest = w.add(box)
  expect(latest.id).not.toBe(original.id)
  expect(() => w.wake(original.id)).toThrow()
  expect(w.sweep('ball', [0.1, 0, 0], [0, 2, 0], [0, 0, 0, 1], [0, -1, 0], 4)?.distance).toBeCloseTo(1.3)
  w.place(latest.id, [1, 0.19, 0], null)
  expect([...w.overlaps([0.9, 0.1, -0.1], [1.1, 0.3, 0.1])]).toEqual([latest.id])
  expect(w.contacts(latest.id, 0.005)[0]?.distance).toBeCloseTo(-0.01)
  w.dispose()
})

describe('PartBodies past the body table', () => {
  it('throws on a body exceeding the budget and never files it', async () => {
    const system = new RigidWorld(await initContacts(), false, { limit: 2 })
    const facets = { register: () => {}, release: () => {} } as unknown as ConveyorFacets
    const bodies = new PartBodies(system, facets)
    const group = { signature: '', bodies: [], conveyorKeys: [], boxIds: [] }
    bodies.begin('deck', group)
    bodies.addStaticBox(1, 0.05, 0.3, 0, 0.75, 0, 0, 0.5)
    bodies.addStaticBox(1, 0.05, 0.3, 2, 0.75, 0, 0, 0.5)
    // the third is a NULL body: thrown, never filed or added
    expect(() => bodies.addStaticBox(1, 0.05, 0.3, 4, 0.75, 0, 0, 0.5)).toThrow(InvalidBody)
    bodies.end()
    expect(group.bodies.length).toBe(2)
    expect(system.count).toBe(2)
    // teardown removes only the real bodies
    expect(() => bodies.destroyAll()).not.toThrow()
    expect(system.count).toBe(0)
    system.dispose()
  })
})
