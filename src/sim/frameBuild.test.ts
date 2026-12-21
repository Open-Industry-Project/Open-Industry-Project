import { expect, it } from 'vitest'
import { PoseCursor } from '../core/cargoChanges'
import { buildFrame, FrameTemplate } from './frameBuild'
import type { LiveBox } from './worldTypes'
import { CargoWireDecoder, CargoWireEncoder } from './cargoWire'
import { CargoSlots } from './cargoSlots'
import initContacts from './contactModule'
import { RigidWorld } from './rigidWorld'

function poseSource(count: number) {
  return {
    positions: new Float32Array(3 * count),
    quats: new Float32Array(4 * count),
    motionColumns() { return this },
  }
}

it('reuses only vacated slots while retaining creation order across growth', async () => {
  const system = new RigidWorld(await initContacts())
  try {
    const boxes: LiveBox[] = []
    const slots = new CargoSlots(system, boxes)
    const add = () => slots.add({ hx: 1, hy: 2, hz: 2 } as LiveBox)
    for (let id = 1; id <= 64; id++) expect(add()).toBe(id)
    const before = slots.byRow
    const held = before[50]!
    const free = before[1]!
    system.module.memory.grow(1)
    slots.remove(1)
    expect(add()).toBe(65)
    expect(before[50]).toBe(held)
    expect(slots.byRow[49]).toBe(held)
    expect(slots.byRow[63]).toBe(free)
    expect(slots.get(2)).toBeUndefined()
    expect(slots.get(51)).toBe(boxes[49])
    expect(slots.get(65)).toBe(boxes[63])
    expect(slots.get(65 + 2 ** 32)).toBeUndefined()
    expect(slots.spawned).toBe(65)
    expect(slots.maxRadius).toBe(3)
    slots.skipTo(81)
    expect(slots.add({ hx: 3, hy: 4, hz: 0 } as LiveBox)).toBe(82)
    expect(slots.maxRadius).toBe(5)
    slots.remove(64)
    expect(slots.maxRadius).toBe(3)
    expect(() => slots.skipTo(81)).toThrow(/sequence/)
    expect(add()).toBe(83)
  } finally { system.dispose() }
})

it('shares completed columns without overwriting a retained snapshot', () => {
  const template = new FrameTemplate()
  const boxes = Array.from({ length: 5 }, (_, id) => ({
    id, hx: 1, hy: 2, hz: 3, kind: 2, caps: 3, color: [1, 0, 1], load: null, ownerId: null,
  } as LiveBox))
  const poses = poseSource(boxes.length)
  const publish = (rev: number, shared = true) =>
    buildFrame(template, rev, boxes, poses, new Set(), undefined, 0, undefined, shared)
  const first = publish(1)
  expect(first.positions.buffer).toBeInstanceOf(SharedArrayBuffer)
  expect(first.ids.buffer).toBeInstanceOf(SharedArrayBuffer)
  const encoder = new CargoWireEncoder()
  const decoder = new CargoWireDecoder()
  const cursor = new PoseCursor()
  cursor.read(first)
  const initial = decoder.accept(structuredClone(encoder.encode(first, true)))
  const retained = structuredClone(first)
  template.observe({ revision: 1, rows: Uint32Array.of(2), length: 1, full: false })
  poses.positions[6] = 3
  const next = publish(1)
  const moved = structuredClone(encoder.encode(next, true))
  expect(moved).not.toHaveProperty('ids')
  expect(moved.shared && moved.layout).toBeUndefined()
  const second = decoder.accept(moved)
  expect(moved.shared && moved.poses?.quats).toBeUndefined()
  expect(second.quats).toBe(initial.quats)
  expect(second.ids).toBe(initial.ids)
  expect(second.positions[6]).toBe(3)
  expect(initial.positions[6]).toBe(0)
  expect(cursor.read(next)!.buffer).toBeInstanceOf(SharedArrayBuffer)
  expect(next.ids.buffer).toBe(first.ids.buffer)
  expect(next.positions[6]).toBe(3)
  expect(retained.positions[6]).toBe(0)
  template.observe({ revision: 2, rows: new Uint32Array(), length: 0, full: false })
  const kept = encoder.encode(publish(1), true)
  expect(kept.shared && kept.poses).toBeUndefined()
  expect(decoder.accept(kept).positions).toBe(second.positions)
  poses.quats[8] = 1
  const rotation = encoder.encode(publish(1), true)
  expect(rotation.shared && rotation.poses?.positions).toBeUndefined()
  expect(decoder.accept(rotation).quats[8]).toBe(1)
  expect(initial.quats[8]).toBe(0)
  boxes.reverse()
  const reordered = publish(2)
  expect(decoder.accept(structuredClone(encoder.encode(reordered, true))).ids[0]).toBe(4)
  encoder.reset()
  expect(new CargoWireDecoder().accept(encoder.encode(reordered, true)).ids[0]).toBe(4)
  expect(retained.ids[0]).toBe(0)
  expect(reordered.ids[0]).toBe(4)
  const transferable = publish(2, false)
  expect(transferable.positions.buffer).toBeInstanceOf(ArrayBuffer)
  expect(reordered).toEqual(transferable)
})

it('keeps all movement between publications and gives each frame its own transferable buffer', () => {
  const template = new FrameTemplate()
  const cursor = new PoseCursor()
  const boxes = Array.from({ length: 100 }, (_, id) => ({
    id, hx: 1, hy: 1, hz: 1, kind: 0, caps: 0, color: [1, 1, 1], load: null, ownerId: null,
  } as LiveBox))
  const poses = poseSource(boxes.length)
  let revision = 0
  const move = (i: number) => {
    poses.positions[i * 3] = ++revision
    template.observe({ revision, full: false, rows: Uint32Array.of(i), length: 1 })
  }
  const frame = () => buildFrame(template, 1, boxes, poses, new Set(), undefined, revision)
  const first = frame()
  expect(cursor.read(first)).toBeUndefined()
  move(78)
  move(31)
  move(78)
  const second = frame()
  expect(cursor.read(second)).toEqual(Uint32Array.of(31, 78))
  expect(first.positions[78 * 3]).toBe(0)
  expect(second.positions[78 * 3]).toBe(3)
  expect(second.positions[31 * 3]).toBe(2)
  structuredClone(second, { transfer: [second.ids.buffer] })
  move(0)
  const third = frame()
  expect(cursor.read(third)).toEqual(Uint32Array.of(0))
  expect(third.positions[78 * 3]).toBe(3)
  expect(third.positions[0]).toBe(4)
})

it('replaces publication columns only when their source changes', () => {
  const template = new FrameTemplate()
  const box = { id: 1, kind: 0, caps: 0, color: [1, 0, 1], load: 'a', partId: 'part', shapeKey: 'crate' } as LiveBox
  const frame = (rev: number) => buildFrame(template, rev, [box], poseSource(1), new Set(), undefined, 0, undefined, true, true)
  const first = frame(1)
  const still = frame(1)
  expect(still.loads).toBe(first.loads)
  expect(still.partIds).toBe(first.partIds)
  expect(still.shapes).toBe(first.shapes)
  box.load = 'b'
  template.loadsDirty = true
  const loaded = frame(1)
  expect(loaded.loads).toEqual(['b'])
  expect(loaded.partIds).toBe(first.partIds)
  box.partId = 'replacement'
  expect(frame(2).partIds).toEqual(['replacement'])
  expect(first.partIds).toEqual(['part'])
  expect(first.loads).toEqual(['a'])
})
