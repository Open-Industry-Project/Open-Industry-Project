import { expect, it } from 'vitest'
import { PendingRows, PoseCursor, PoseStream } from '../../core/cargoChanges'
import type { BoxFrame } from '../../core/frame'
import { RecordingEncoder } from '../../core/live/recording'
import { PARCEL_VERTICES } from '../../core/parcelMesh'
import { applyPoses, packPoses } from './recordingPoses'

it('encodes the same bytes across skipped samples, a gap, a keyframe and removals', () => {
  const stream = new PoseStream()
  const cursor = new PoseCursor()
  const pending = new PendingRows()
  const full = new RecordingEncoder()
  const sparse = new RecordingEncoder()
  const mirror = {} as BoxFrame
  const n = 70
  const frame: BoxFrame = {
    count: n, ids: Uint32Array.from({ length: n }, (_, i) => i + 1),
    positions: new Float32Array(3 * n), quats: new Float32Array(4 * n),
    halfExtents: new Float32Array(3 * n).fill(0.5), colors: new Float32Array(3 * n),
    kinds: new Uint8Array(n), partIds: Array(n).fill(null), simTime: 0,
  }
  for (let i = 0; i < n; i++) frame.quats[4 * i + 3] = 1
  function observe(t: number, moved?: number[], sample = true, delivered = true) {
    const f = { ...frame, simTime: t, tags: { sensor: { active: t > 1 } } }
    stream.publish(f, moved && Uint32Array.from(moved))
    if (!delivered) return
    pending.addPublished(cursor.read(f))
    if (!sample) return
    const rows = pending.take(f.count)
    const patch: Partial<BoxFrame> = { ...f }
    const poses = rows && packPoses(f, rows, patch)
    if (poses) expect(patch.positions).toBeUndefined()
    Object.assign(mirror, structuredClone(patch))
    if (poses) applyPoses(mirror, poses)
    expect(sparse.encode(mirror, null, t === 6, 100000, rows, patch)).toEqual(full.encode(f, null, t === 6, 100000))
    return rows
  }
  expect(observe(0)).toBeUndefined()
  frame.positions[3 * 63] = 1
  observe(1, [63], false)
  frame.quats.set([1, 0, 0, 0], 4 * 31)
  frame.positions[3 * 63] = 2
  expect(observe(2, [31, 63])).toEqual(Uint32Array.of(31, 63))
  frame.positions[3 * 5] = 4
  observe(3, [5, 31], false, false)
  frame.positions[3 * 9] = 3
  expect(observe(4, [9, 31])).toEqual(Uint32Array.of(5, 9, 31))
  frame.deformations = [{ id: 1, positions: new Float32Array(3 * PARCEL_VERTICES) }]
  expect(observe(5, [])).toHaveLength(0)
  frame.deformations[0]!.positions[3] = 1
  expect(observe(6, [])).toHaveLength(0)
  frame.deformations = undefined
  frame.ids.reverse()
  frame.count--
  observe(7, undefined, false)
  expect(observe(8, [])).toBeUndefined()
})

it('skips unchanged record fields and retains their values in keyframes until explicit removal', () => {
  const full = new RecordingEncoder()
  const incremental = new RecordingEncoder()
  const mirror: BoxFrame = {
    count: 0, ids: new Uint32Array(), positions: new Float32Array(), quats: new Float32Array(),
    halfExtents: new Float32Array(), colors: new Float32Array(), kinds: new Uint8Array(), partIds: [], simTime: 0,
  }
  const sample = (patch: Partial<BoxFrame>) => {
    Object.assign(mirror, patch)
    const watch = { Tick: mirror.simTime }
    const expected = full.encode(mirror, watch, false, 100000)
    const frame = { ...mirror }
    for (const field of ['tags', 'conveyorSpeeds', 'dressings', 'shapeRefs', 'deformations']) {
      if (!Object.hasOwn(patch, field)) Object.defineProperty(frame, field, {
        get() { throw Error('Unexpected recording read of ' + field) },
      })
    }
    expect(incremental.encode(frame, watch, false, 100000, undefined, patch)).toEqual(expected)
  }
  sample({ simTime: 0, tags: { eye: { hit: true } }, conveyorSpeeds: { belt: 1 }, dressings: [], shapeRefs: {}, deformations: undefined })
  sample({ simTime: 1, lamps: { eye: { lit: true } } })
  sample({ simTime: 5 })
  sample({ simTime: 6, tags: undefined, conveyorSpeeds: undefined, dressings: undefined, shapeRefs: undefined })
  sample({ simTime: 10 })
})
