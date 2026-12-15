// Cargo columns and load metadata shared by complete frames and worker publications.
import type { BoxFrame, CargoShapeRef, FrameDressing } from '../core/frame'
import { PendingRows, PoseStream, type CargoChanges } from '../core/cargoChanges'
import type { CargoMarkValue } from '../core/parts/partPackage'
import { marksOf } from './worldTypes'
import type { LiveBox, UnitLoad } from './worldTypes'

/** The last published pose columns and the columns fixed at spawn. Ownership, marks and loads can change in place. */
export class FrameTemplate {
  rev = -1
  buffer: ArrayBufferLike = new ArrayBuffer(0)
  poses?: SharedArrayBuffer
  shapes?: (string | null)[]
  readonly partIds: (string | null)[] = []
  readonly authored: LiveBox[] = []
  loads?: (string | null)[]
  loadsDirty = true
  readonly stream = new PoseStream()
  private readonly pending = new PendingRows()
  private observed = false

  /** A repeated read of the same snapshot contributes no additional rows. */
  observe(changes?: CargoChanges): void {
    this.observed = true
    if (changes) this.pending.add(changes.full ? undefined : changes.rows, changes.length)
  }

  moved(count: number): Uint32Array | undefined {
    if (!this.observed) this.pending.add(undefined)
    this.observed = false
    return this.pending.take(count)
  }
}

/** the frame for this step; `snap` is the batched pose rows */
export function buildFrame(
  template: FrameTemplate,
  rev: number,
  boxes: readonly LiveBox[],
  snap: Float32Array,
  units: ReadonlySet<UnitLoad>,
  liveDressings: ReadonlyMap<number, ReadonlyMap<string, FrameDressing>>,
  simTime: number,
  shapeRefs: ReadonlyMap<string, CargoShapeRef> = new Map(),
  shared = false,
): BoxFrame {
  const count = boxes.length
  // The worker transfers these columns together. Keep the byte columns last for float alignment.
  const bytes = count * Float32Array.BYTES_PER_ELEMENT
  const rebuild = template.rev !== rev || shared !== !!template.poses
  const rows = template.moved(count)
  const moved = rebuild ? undefined : rows
  // The worker publishes immutable blocks. Readers can retain any frame across a pause,
  // replay or export. Never overwrite a block after handing it to another thread.
  if (rebuild) {
    template.buffer = shared ? new SharedArrayBuffer(7 * bytes + 2 * count) : new ArrayBuffer(14 * bytes + 2 * count)
    template.poses = undefined
  }
  if (shared && moved?.length !== 0) {
    template.poses = moved ? template.poses!.slice(0) : new SharedArrayBuffer(7 * bytes)
  }
  const packed = new Float32Array(template.poses ?? template.buffer, shared ? 0 : bytes, count * 7)
  const n = moved?.length ?? count
  for (let j = 0; j < n; j++) {
    const i = moved ? moved[j]! : j
    const o = i * 7
    const p = i * 3
    const q = count * 3 + i * 4
    packed[p] = snap[o]!
    packed[p + 1] = snap[o + 1]!
    packed[p + 2] = snap[o + 2]!
    packed[q] = snap[o + 3]!
    packed[q + 1] = snap[o + 4]!
    packed[q + 2] = snap[o + 5]!
    packed[q + 3] = snap[o + 6]!
  }
  const buffer = shared || rebuild ? template.buffer : template.buffer.slice(0)
  const poseBuffer = template.poses ?? buffer
  const poseOffset = shared ? 0 : bytes
  const extentsOffset = shared ? bytes : 8 * bytes
  const ids = new Uint32Array(buffer, 0, count)
  const positions = new Float32Array(poseBuffer, poseOffset, count * 3)
  const quats = new Float32Array(poseBuffer, poseOffset + 3 * bytes, count * 4)
  const halfExtents = new Float32Array(buffer, extentsOffset, count * 3)
  const colors = new Float32Array(buffer, extentsOffset + 3 * bytes, count * 3)
  const kinds = new Uint8Array(buffer, extentsOffset + 6 * bytes, count)
  const caps = new Uint8Array(buffer, extentsOffset + 6 * bytes + count, count)
  if (rebuild) {
    template.partIds.length = 0
    template.authored.length = 0
    let shapes: (string | null)[] | undefined
    for (let i = 0; i < count; i++) {
      const box = boxes[i]!
      template.partIds.push(box.partId ?? box.ownerId)
      if (box.partId) template.authored.push(box)
      if (box.shapeKey !== undefined) (shapes ??= new Array<string | null>(count).fill(null))[i] = box.shapeKey
      ids[i] = box.id
      kinds[i] = box.kind
      caps[i] = box.caps
      colors[i * 3] = box.color[0]
      colors[i * 3 + 1] = box.color[1]
      colors[i * 3 + 2] = box.color[2]
      halfExtents[i * 3] = box.hx
      halfExtents[i * 3 + 1] = box.hy
      halfExtents[i * 3 + 2] = box.hz
    }
    // Each frame must own its buffer. The worker transfers it and headless callers may retain it.
    if (!shared) template.buffer = buffer.slice(0)
    template.shapes = shapes
    template.rev = rev
  }
  if (rebuild || template.loadsDirty) {
    template.loads = undefined
    for (let i = 0; i < count; i++) {
      const load = boxes[i]!.load
      if (load !== null) (template.loads ??= new Array<string | null>(count).fill(null))[i] = load
    }
    template.loadsDirty = false
  }
  const shapes = template.shapes?.slice()
  const partIds = template.partIds.slice()
  const loads = template.loads?.slice()
  let marks: Record<string, Record<string, CargoMarkValue>> | undefined
  for (const box of template.authored) {
    const m = marksOf(box)
    if (m && Object.keys(m).length) (marks ??= {})[box.partId!] = m
  }
  const refs = shapes && shapeRefs.size > 0 ? Object.fromEntries(shapeRefs) : undefined
  // An authored unit load's own attributes are its unit's marks.
  for (const u of units) if (u.partId && Object.keys(u.marks).length) (marks ??= {})[u.partId] = { ...u.marks }
  // dressings on loads, each riding its anchor (removeBox drops a dressing with its anchor)
  let dressings: FrameDressing[] | undefined
  if (liveDressings.size > 0) {
    dressings = []
    for (const m of liveDressings.values()) for (const d of m.values()) dressings.push(d)
  }
  const frame: BoxFrame = { count, ids, positions, quats, halfExtents, colors, kinds, caps, partIds, simTime, ...(dressings ? { dressings } : {}), ...(marks ? { marks } : {}), ...(shapes ? { shapes } : {}), ...(refs ? { shapeRefs: refs } : {}), ...(loads ? { loads } : {}) }
  template.stream.publish(frame, moved)
  return frame
}
