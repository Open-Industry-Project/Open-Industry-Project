import { PendingRows } from '../../core/cargoChanges'
import type { BoxFrame } from '../../core/frame'
import { fromTRS, ident, mul } from '../../core/geometry/affine'
import type { Piece } from './piece'
import { rustGatherBodyPoses } from './sceneMeshKernel'
import type { Instance, ScenePort } from './table'

export interface MotionBody<T> {
  readonly id?: number
  /** Deforming shells and the pilot's load supply their own draw poses. */
  readonly manualPose?: boolean
  slots: readonly { item: Instance<T>; local?: readonly number[] }[]
}
const identity = ident()
const all = new Uint32Array(0)
const none = new Float32Array(0)

function bind<T>(links: boolean, port: ScenePort, bodies: readonly MotionBody<T>[], rowOf: (slot: Instance<T>) => number) {
  const ends = new Uint32Array(bodies.length)
  let n = 0
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i]!
    if (!body.manualPose) n += body.slots.length
    ends[i] = n
  }
  let compact = !links
  for (const body of bodies) {
    if (!compact) break
    if (!body.manualPose) for (const { local: m } of body.slots) {
      if (m && (m.length !== 16 || m[1] !== 0 || m[2] !== 0 || m[3] !== 0 || m[4] !== 0 ||
          m[6] !== 0 || m[7] !== 0 || m[8] !== 0 || m[9] !== 0 || m[11] !== 0 ||
          m[12] !== 0 || m[13] !== 0 || m[14] !== 0 || m[15] !== 1)) {
        compact = false
        break
      }
    }
  }
  const rows = new Uint32Array(n), local = new Float64Array(n * (compact ? 3 : 16))
  let centered = true
  let at = 0
  for (const body of bodies) if (!body.manualPose) for (const s of body.slots) {
    const m = s.local ?? identity
    if (m[12] || m[13] || m[14]) centered = false
    rows[at] = rowOf(s.item)
    if (compact) {
      local[at * 3] = m[0]!
      local[at * 3 + 1] = m[5]!
      local[at * 3 + 2] = m[10]!
    } else local.set(m, at * 16)
    at++
  }
  port.bind_motion(links, ends, rows, local)
  return centered
}

/** Only the latest pose columns need to reach a draw. The row set covers every
 * publication since the last draw, including a rotation before a translation. */
export class BodyPoses<T> {
  private bodies?: readonly MotionBody<T>[]
  private next?: BoxFrame
  private rotated = false
  private bound = false
  private boundIds?: Uint32Array
  private pending = new PendingRows()

  stage(bodies: readonly MotionBody<T>[], frame: BoxFrame, rows: Uint32Array | undefined, rotated: boolean) {
    if (rows?.length === 0 || !bodies.length) return
    if (bodies !== this.bodies) {
      this.bodies = bodies
      this.bound = false
      this.pending.take(bodies.length)
    }
    this.pending.addPublished(rows)
    this.rotated ||= rotated
    this.next = frame
  }

  /** A topology edit before the draw moves pending rows back to the regular upload. */
  detach(bodies: readonly MotionBody<T>[], dirty?: Set<Instance<T>>) {
    if (bodies !== this.bodies) return false
    const pending = !!this.next
    if (this.next && dirty) {
      const rows = this.pending.take(bodies.length)
      const count = rows?.length ?? bodies.length
      for (let i = 0; i < count; i++) {
        const body = bodies[rows ? rows[i]! : i]!
        if (!body.manualPose) for (const s of body.slots) dirty.add(s.item)
      }
    }
    this.next = this.bodies = undefined
    this.boundIds = undefined
    this.rotated = this.bound = false
    this.pending = new PendingRows()
    return pending
  }

  invalidate() { this.bound = false }
  boundTo(frame: BoxFrame) { return this.bound && this.boundIds === frame.ids }
  repacked() {
    if (this.bodies) this.detach(this.bodies)
  }

  flush(port: ScenePort, rowOf: (slot: Instance<T>) => number) {
    const next = this.next
    if (!next) return
    let rows = this.pending.take(next.count)
    let rotate = this.rotated
    if (!this.bound) {
      // An offset attachment needs its current orientation once per binding.
      if (!bind(false, port, this.bodies!, rowOf)) {
        rows = undefined
        rotate = true
      }
      // A native publication addresses products by row. Check the stable product
      // order once per slot binding, including joined products and soft bodies.
      this.boundIds = port.body_publication && this.bodies!.length === next.count &&
        this.bodies!.every((body, i) => body.id === next.ids[i]) ? next.ids : undefined
      this.bound = true
    }
    if (this.boundIds === next.ids && (!rows || rows.length) && port.body_publication?.(rows ?? all, next, rotate)) {
      this.next = undefined
      this.rotated = false
      return
    }
    const { positions: p, quats: q } = next
    if (!rows) port.body_poses(all, p, rotate ? q : none)
    else if (rows.length) {
      const gathered = rustGatherBodyPoses(rows, p, q, rotate)
      port.body_poses(rows, gathered.positions, gathered.rotations)
    }
    this.next = undefined
    this.rotated = false
  }
}

/** One resolved machine link can carry several rigid meshes. Keep its scale
 * and rotation at authoring precision until the final composition. */
interface LinkSource {
  readonly part?: { readonly id: string }
  readonly linkPoses: Float64Array
  readonly template: { scale: number }
  world(link: string): readonly number[]
}

export class MachineLink<T> implements MotionBody<T> {
  slots: { item: Instance<T>; local: readonly number[] }[] = []
  row = -1
  queued = -1
  compression = 0
  sentCompression = 0
  private previous?: readonly number[]
  private lastShrink = 0
  private compressed?: number[]
  constructor(readonly source: LinkSource, readonly offset: number, readonly name: string, readonly squash?: Piece['squash']) {}
  get model() {
    const parent = this.source.world(this.name)
    if (!this.compression || !this.squash) return parent
    const shrink = this.squash.amount * this.compression
    if (parent !== this.previous || this.lastShrink !== shrink) {
      this.previous = parent
      this.lastShrink = shrink
      this.compressed = mul(parent, fromTRS([0, this.squash.anchor * shrink, 0], undefined, [1, 1 - shrink, 1]))
    }
    return this.compressed!
  }
}

// Position, quaternion, uniform scale, compression and its local pivot.
const noAdjustments = new Float64Array(0)

export class LinkPoses<T> {
  private active = new Set<MachineLink<T>>()
  private dirty: MachineLink<T>[] = []
  private bound = false
  private rows = new Uint32Array(0)
  private placements = noAdjustments
  private adjustments = noAdjustments
  private ordered: MachineLink<T>[] = []

  get boundLinks() { return this.bound ? this.ordered : undefined }

  coveredBy(mapped?: Uint8Array) {
    return !this.dirty.length || (this.bound && !!mapped && this.dirty.every(link =>
      mapped[link.row] && link.compression === link.sentCompression))
  }

  attach(link: MachineLink<T>, item: Instance<T>, local: readonly number[]) {
    link.slots.push({ item, local })
    if (this.active.has(link)) this.bound = false
  }

  release(link: MachineLink<T>, item: Instance<T>) {
    const rows = link.slots
    const i = rows.findIndex(s => s.item === item)
    if (i === -1) return
    rows[i] = rows[rows.length - 1]!
    rows.pop()
    if (!this.active.has(link)) return
    this.invalidate()
    if (!rows.length) {
      if (link.queued >= 0) {
        const tail = this.dirty.pop()!
        if (tail !== link) {
          tail.queued = link.queued
          this.dirty[link.queued] = tail
        }
        link.queued = -1
      }
      this.active.delete(link)
    }
  }

  move(link: MachineLink<T>) {
    if (!link.slots.length || link.queued >= 0) return
    if (!this.active.has(link)) {
      this.active.add(link)
      this.bound = false
    }
    link.queued = this.dirty.length
    this.dirty.push(link)
  }

  invalidate() {
    this.bound = false
    this.ordered.length = 0
  }

  private clear() {
    for (let i = 0; i < this.dirty.length; i++) this.dirty[i]!.queued = -1
    this.dirty.length = 0
  }

  repacked() {
    for (const link of this.active) link.sentCompression = link.compression
    this.clear()
  }
  flush(port: ScenePort, rowOf: (slot: Instance<T>) => number) {
    const n = this.dirty.length
    if (!n) return
    if (!this.bound) {
      this.ordered = [...this.active]
      for (let i = 0; i < this.ordered.length; i++) this.ordered[i]!.row = i
      bind(true, port, this.ordered, rowOf)
      this.bound = true
    }
    if (this.rows.length < n) {
      this.rows = new Uint32Array(n)
      this.placements = new Float64Array(n * 7)
    }
    const dense = n === this.ordered.length
    const rows = dense ? all : this.rows.subarray(0, n)
    if (!dense) {
      for (let i = 0; i < n; i++) rows[i] = this.dirty[i]!.row
      rows.sort()
    }
    const values = this.placements
    let count = 0
    for (let i = 0; i < n; i++) {
      const link = this.ordered[dense ? i : rows[i]!]!
      const { source, offset, squash, compression } = link
      link.sentCompression = compression
      const poses = source.linkPoses
      const dest = i * 7
      for (let k = 0; k < 7; k++) values[dest + k] = poses[offset + k]!
      const scale = source.template.scale
      const shrink = squash ? compression * squash.amount : 0
      if (scale === 1 && shrink === 0) continue
      if (this.adjustments.length < count + 4) {
        const more = new Float64Array(Math.max(16, count * 2))
        more.set(this.adjustments)
        this.adjustments = more
      }
      // Index the submitted poses, including when their scene rows are sparse.
      this.adjustments[count++] = i
      this.adjustments[count++] = scale
      this.adjustments[count++] = shrink
      this.adjustments[count++] = squash?.anchor ?? 0
    }
    port.link_poses(rows, values.length === n * 7 ? values : values.subarray(0, n * 7),
      count ? this.adjustments.subarray(0, count) : noAdjustments)
    this.clear()
  }
}
