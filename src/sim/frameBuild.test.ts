import { expect, it } from 'vitest'
import { PoseCursor } from '../core/cargoChanges'
import { buildFrame, FrameTemplate } from './frameBuild'
import type { LiveBox } from './worldTypes'
import { CargoSlots } from './cargoSlots'

it('reuses only vacated slots while retaining creation order across growth', () => {
  const boxes: LiveBox[] = []
  const slots = new CargoSlots(boxes)
  for (let id = 1; id <= 64; id++) slots.add({ id } as LiveBox)
  const held = slots.byRow[50]!
  const free = slots.byRow[1]!
  slots.remove(1)
  slots.add({ id: 65 } as LiveBox)
  expect(slots.byRow[49]).toBe(held)
  expect(slots.byRow[63]).toBe(free)
  expect(slots.get(2)).toBeUndefined()
  expect(slots.get(51)).toBe(boxes[49])
  expect(slots.get(65)).toBe(boxes[63])
})

it('shares completed columns without overwriting a retained snapshot', () => {
  const template = new FrameTemplate()
  const boxes = Array.from({ length: 5 }, (_, id) => ({
    id, hx: 1, hy: 2, hz: 3, kind: 2, caps: 3, color: [1, 0, 1], load: null, ownerId: null,
  } as LiveBox))
  const poses = new Float32Array(35)
  const publish = (rev: number, shared = true) =>
    buildFrame(template, rev, boxes, poses, new Set(), new Map(), 0, undefined, shared)
  const first = publish(1)
  expect(first.positions.buffer).toBeInstanceOf(SharedArrayBuffer)
  expect(first.ids.buffer).toBeInstanceOf(SharedArrayBuffer)
  const retained = structuredClone(first)
  template.observe({ revision: 1, rows: Uint32Array.of(2), length: 1, full: false })
  poses[14] = 3
  const next = publish(1)
  expect(next.ids.buffer).toBe(first.ids.buffer)
  expect(next.positions[6]).toBe(3)
  expect(retained.positions[6]).toBe(0)
  template.observe({ revision: 2, rows: new Uint32Array(), length: 0, full: false })
  expect(publish(1).positions.buffer).toBe(next.positions.buffer)
  boxes.reverse()
  const reordered = publish(2)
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
  const poses = new Float32Array(7 * boxes.length)
  let revision = 0
  const move = (i: number) => {
    poses[i * 7] = ++revision
    template.observe({ revision, full: false, rows: Uint32Array.of(i), length: 1 })
  }
  const frame = () => buildFrame(template, 1, boxes, poses, new Set(), new Map(), revision)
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
