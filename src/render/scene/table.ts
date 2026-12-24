import { BodyPoses, LinkPoses, MachineLink, type MotionBody } from './bodyPoses'
import { DragPoses, RigidSlot } from './dragPoses'
import type { BoxFrame } from '../../core/frame'
import { RollerPhases } from './rollers'
import { ident, mul } from '../../core/geometry/affine'
import { BagMesh } from './bagMesh'
import { CUBE, deformMesh, ParcelMesh, VERTEX_WORDS, type Mesh } from './mesh'
import { packet, writePose, writeSurface, type BatchRow } from './packet'
import { finish, GLOW, QUERY_ONLY, TILED, UNLIT, type Surface } from './surface'

/** A viewport or offscreen host accepts the same batched geometry and sparse updates. */
export interface ScenePort {
  geometry(bytes: Uint8Array, clear: boolean, pages?: Uint32Array): void
  release_texture_pages?(): number
  grow(inserts: Uint32Array): void
  update(rows: Uint32Array, poses: Float32Array): void
  drag_poses?(op: number, ...columns: (Uint32Array | Float32Array | Float64Array)[]): void
  link_poses(rows: Uint32Array, poses: Float64Array, adjustments: Float64Array): void
  bind_motion(links: boolean, ends: Uint32Array, slots: Uint32Array, local: Float64Array): void
  body_poses(rows: Uint32Array, positions: Float32Array, rotations: Float32Array): void
  body_publication?(rows: Uint32Array, frame: BoxFrame, rotate: boolean): boolean
  shells(draws: Uint32Array, positions: Float32Array): void
  deform(draw: number, vertices: Float32Array, sphere: Float32Array): void
  materials(rows: Uint32Array, surfaces: Uint32Array): void
  rollers(words: Uint32Array): void
  fabric(rows: Uint32Array, offsets: Uint32Array): void
}

interface BeamMount {
  part: string
  name: string
  link?: { index: number; count: number }
  shape: readonly number[]
}

interface Batch<T> {
  draw: number
  mesh: Mesh
  first: number
  capacity: number
  slots: (Instance<T> | null)[]
  free: number[]
  surface: Surface
  key: number
}

/** A stable owner and slot survive buffer growth. Only the offset of a batch can move. */
export interface Instance<T> extends BatchRow {
  readonly owner: T
  readonly batch: Batch<T>
  /** Local address, reassigned when a full scene upload closes gaps. */
  index: number
}

/** Rust composes the visible poses. Only queries, editing and a full scene
 * upload need the same matrices on the page. */
class Attachment<T> implements Instance<T> {
  private parent?: readonly number[]
  private composed?: number[]
  color: Surface['color']

  constructor(readonly owner: T, readonly batch: Batch<T>, public index: number, public surface: Surface,
    public visible: boolean, readonly body: { readonly model: readonly number[] },
    private readonly local: readonly number[]) {
    this.color = surface.color
  }

  get model() {
    const parent = this.body.model
    if (this.local === identity) return parent
    if (this.parent !== parent) {
      this.parent = parent
      this.composed = mul(parent, this.local)
    }
    return this.composed!
  }
}

export const rowOf = <T>(i: Instance<T>) => i.batch.first + i.index

function key(surface: Surface) {
  // Flat shaders have no sampler. Even a missing texture has to stay in the sampled pass.
  const bits = (surface.flags & ~(GLOW | 0xffff << 10)) | ((surface.flags & 7) === UNLIT && !surface.map && !surface.lightMap ? 0x10000 : 0)
  return (surface.page ?? 0) * 0x100000000 + bits
}

function pages<T>(groups: Batch<T>[]) {
  return groups.some(g => g.surface.page) ? Uint32Array.from(groups, g => g.surface.page ?? 0) : undefined
}

function reserve(n: number) {
  return n <= 1 ? 1 : n + Math.min(512, Math.ceil(n / 4))
}

export const OPENING_ROWS = 8
const defaultSurface = finish(0xffffff)
const identity = ident()

class Changes<T> {
  items = new Set<Instance<T>>()
  indices = new Uint32Array(0)
  values = new Uint32Array(0)
  floats = new Float32Array(0)
  readonly width: number

  constructor(width: number) {
    this.width = width
  }

  reset(reserved: number) {
    this.items.clear()
    if (this.indices.length > reserved * 2 + 128) {
      this.indices = new Uint32Array(0)
      this.values = new Uint32Array(0)
      this.floats = new Float32Array(0)
    }
  }
  sorted() {
    const sorted = [...this.items].sort((a, b) => rowOf(a) - rowOf(b))
    const n = sorted.length
    if (n > this.indices.length) {
      this.indices = new Uint32Array(reserve(n))
      this.values = new Uint32Array(this.indices.length * this.width)
      this.floats = new Float32Array(this.values.buffer)
    }
    for (let j = 0; j < n; j++) this.indices[j] = rowOf(sorted[j]!)
    return sorted
  }
}

/** The editor retains only instance handles and mesh definitions. Rust owns visibility and drawing. */
export class SceneTable<T> {
  readonly rollers = new RollerPhases()
  readonly bodies = new BodyPoses<T>()
  readonly links = new LinkPoses<T>()
  readonly beams = new Map<Instance<T>, BeamMount>()
  beamRevision = 0
  private byShape = new Map<Mesh, Map<number, Batch<T>>>()
  private batches: Batch<T>[] = []
  private resident = 0
  private layoutChanged = false
  private reusable = new Map<number, Set<Batch<T>>>()
  private changedShapes = new Set<Batch<T>>()
  private shellRows = new Uint32Array(0)
  private shellPoints = new Float32Array(0)
  private poses = new Changes<T>(20)
  private drag?: DragPoses<T>
  private paints = new Changes<T>(4)
  private offsets = new Changes<T>(1)
  private vacated = new Set<Instance<T>>()
  private compact = false
  private samples: 1 | 4
  private shadow: boolean
  private active = 0
  private vacantBytes = 0
  private reserved = 0
  private triangles = 0
  revision = 0
  textures?: { bind(s: Surface): Surface; release(s: Surface): void; trim(count: number): void }

  constructor(samples: 1 | 4, shadow: boolean) {
    this.samples = samples
    this.shadow = shadow
  }

  /** A shared unit box is available immediately, even in an empty project. */
  opening(): Uint8Array {
    const batch = this.batch(CUBE, defaultSurface)
    batch.capacity = OPENING_ROWS
    this.resident = this.reserved = 0
    this.reindex()
    return packet(this.batches, this.samples, this.shadow)
  }

  // A drag can replace a whole procedural part every frame. Reuse the old
  // vertex range if it has no remaining instances or other material variants.
  private reuse(mesh: Mesh, flags: number) {
    const options = this.reusable.get(mesh.vertices.length)
    if (!options?.size) return
    const indices = mesh.indices
    for (const b of options) {
      if (b.key !== flags || b.mesh.indices.length !== indices.length ||
          this.byShape.get(b.mesh)?.size !== 1) continue
      // The native deformation API derives the vertex span from the indices.
      let lo = false, hi = false
      const last = mesh.vertices.length / VERTEX_WORDS - 1
      let i = 0
      for (; i < indices.length && indices[i] === b.mesh.indices[i]; i++) {
        if (indices[i] === 0) lo = true
        if (indices[i] === last) hi = true
      }
      if (!lo || !hi || i !== indices.length) continue
      this.byShape.delete(b.mesh)
      b.mesh = mesh
      this.changedShapes.add(b)
      return b
    }
  }

  private batch(mesh: Mesh, surface: Surface): Batch<T> {
    const flags = key(surface)
    let variants = this.byShape.get(mesh)
    if (!variants) this.byShape.set(mesh, variants = new Map())
    let batch = variants.get(flags)
    if (!batch) {
      batch = this.reuse(mesh, flags)
      if (batch) batch.surface = surface
      else {
        batch = { mesh, draw: this.batches.length, first: 0, capacity: 0, slots: [], free: [], surface, key: flags }
        this.batches.push(batch)
        this.layoutChanged = true
      }
      variants.set(flags, batch)
    }
    this.reusable.get(mesh.vertices.length)?.delete(batch)
    return batch
  }

  enableDragPoses() { this.drag = new DragPoses<T>() }

  add(owner: T, mesh: Mesh, surface: Surface, model: readonly number[] = identity, visible = true,
    body?: { readonly model: readonly number[] }, rigid = false): Instance<T> {
    const original = surface
    if (this.textures) surface = this.textures.bind(surface)
    const batch = this.batch(mesh, surface)
    const index = batch.free.pop() ?? batch.slots.length
    if (batch.slots.length && batch.free.length === batch.slots.length - 1 && batch.slots[index] === null) {
      this.vacantBytes -= mesh.vertices.byteLength + mesh.indices.byteLength
    }
    // Animated offsets are per row, even on instances of the same part.
    if (surface === original && surface.flags & TILED) surface = { ...surface }
    const slot = body ? new Attachment(owner, batch, index, surface, visible, body, model)
      : rigid && this.drag ? new RigidSlot(owner, batch, index, surface, visible, model)
      : { owner, batch, index, model, surface, color: surface.color, visible }
    if (body instanceof MachineLink) this.links.attach(body, slot, model)
    else if (body) this.bodies.invalidate()
    if (index === batch.slots.length) batch.slots.push(slot)
    else batch.slots[index] = slot
    if (index >= batch.capacity) this.layoutChanged = true
    if (batch.capacity) {
      this.poses.items.add(slot)
      this.paints.items.add(slot)
    }
    this.active++
    this.revision++
    if (visible && !(surface.flags & QUERY_ONLY)) this.triangles += mesh.indices.length / 3
    return slot
  }

  /** A deformable shape has its own draw and fixed topology. Its buffers survive across frames. */
  deform(slot: Instance<T>, positions: Float32Array) {
    const b = slot.batch
    if (b.slots[slot.index] !== slot || b.slots.length - b.free.length !== 1 || this.byShape.get(b.mesh)?.size !== 1) {
      throw Error('Deformation requires an exclusive mesh')
    }
    const moved = b.mesh instanceof ParcelMesh || b.mesh instanceof BagMesh ? b.mesh.update(positions) : deformMesh(b.mesh, positions)
    if (moved && b.capacity) this.changedShapes.add(b)
  }

  detach(bodies: readonly MotionBody<T>[]) {
    this.bodies.detach(bodies, this.poses.items)
  }

  // A new draw publishes its final poses and materials in the geometry
  // packet. Growing an existing draw still needs separate row updates.
  touch(slot: Instance<T>) {
    if (slot.batch.capacity) this.poses.items.add(slot)
  }

  beam(slot: Instance<T>, mount?: BeamMount) {
    if (mount) this.beams.set(slot, mount)
    else if (!this.beams.delete(slot)) return
    this.beamRevision++
  }

  move(slot: Instance<T>, model: readonly number[]) {
    slot.model = model
    this.touch(slot)
  }

  placeRigid(slot: Instance<T>, root: readonly number[], local: readonly number[]) {
    if (!this.drag || !(slot instanceof RigidSlot)) return false
    if (slot.batch.capacity) {
      this.drag.place(slot, root, local)
      this.poses.items.add(slot)
    } else slot.place(root, local)
    return true
  }

  show(slot: Instance<T>, on: boolean, reflectedOnly = false) {
    if (slot.visible === on && !!slot.reflectedOnly === reflectedOnly) return
    if (slot.visible !== on && !(slot.surface.flags & QUERY_ONLY)) this.triangles += (on ? 1 : -1) * slot.batch.mesh.indices.length / 3
    slot.visible = on
    slot.reflectedOnly = reflectedOnly
    this.touch(slot)
  }

  paint(slot: Instance<T>, surface: Surface) {
    if (slot.batch.key !== key(surface)) throw Error('An instance cannot change its draw pass')
    slot.color = surface.color
    slot.surface = surface.flags & TILED ? { ...surface } : surface
    if (!slot.batch.capacity) return
    this.poses.items.add(slot)
    this.paints.items.add(slot)
    this.offsets.items.delete(slot)
  }

  fabric(slot: Instance<T>, scale: number, offset: number, rate: number) {
    const s = slot.surface
    if (s.uvRate === undefined) throw Error('Fabric motion requires a single texture')
    if (s.uvRate === rate && s.lightMap === scale) return this.scroll(slot, offset)
    s.lightMap = scale
    s.light = offset
    s.uvRate = rate
    if (!slot.batch.capacity) return
    this.paints.items.add(slot)
    this.offsets.items.delete(slot)
  }
  scroll(slot: Instance<T>, offset: number) {
    if (!(slot.surface.flags & TILED)) throw Error('UV scroll requires a tiled surface')
    if (slot.surface.light === offset) return
    slot.surface.light = offset
    if (slot.batch.capacity && !this.paints.items.has(slot)) this.offsets.items.add(slot)
  }

  remove(slot: Instance<T>) {
    if (this.beams.size) this.beam(slot)
    const { batch, index } = slot
    if (batch.slots[index] !== slot) return
    if (slot instanceof Attachment && slot.body instanceof MachineLink) this.links.release(slot.body, slot)
    this.textures?.release(slot.surface)
    this.show(slot, false)
    this.active--
    this.revision++
    this.poses.items.delete(slot)
    this.paints.items.delete(slot)
    this.offsets.items.delete(slot)
    if (index < batch.capacity) this.vacated.add(slot)
    batch.slots[index] = null
    batch.free.push(index)
    if (batch.capacity && batch.free.length === batch.slots.length && this.byShape.get(batch.mesh)?.size === 1) {
      const size = batch.mesh.vertices.length
      let options = this.reusable.get(size)
      if (!options) this.reusable.set(size, options = new Set())
      options.add(batch)
    }
    if (batch.free.length === batch.slots.length) this.vacantBytes += batch.mesh.vertices.byteLength + batch.mesh.indices.byteLength
  }

  /** Discard evicted project shapes on the next flush, while retaining the device and pipelines. */
  get hasUnused() { return this.vacantBytes > 0 || this.reserved > this.active * 2 + 128 }
  releaseUnused() { this.compact = true }

  *visible() {
    for (const batch of this.batches) for (const slot of batch.slots) if (slot?.visible && !(slot.surface.flags & QUERY_ONLY)) yield slot
  }

  instance(row: number): Instance<T> | null {
    let lo = 0, hi = this.batches.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const b = this.batches[mid]!
      if (row < b.first) hi = mid
      else if (row >= b.first + b.capacity) lo = mid + 1
      else return b.slots[row - b.first] ?? null
    }
    return null
  }

  /** Idle check for edits that reuse slots and move whole batches. */
  audit() {
    let active = 0, triangles = 0, offset = 0
    for (const b of this.batches) {
      if (!this.layoutChanged && (b.first !== offset || b.slots.length > b.capacity)) return 'Inconsistent row range'
      if (this.byShape.get(b.mesh)?.get(b.key) !== b) return 'Missing geometry batch'
      offset += b.capacity
      const free = new Set(b.free)
      if (free.size !== b.free.length || b.free.some(i => i >= b.slots.length)) return 'Invalid free rows'
      for (let i = 0; i < b.slots.length; i++) {
        const slot = b.slots[i]
        if (free.has(i) === !!slot) return 'Incorrect slot occupancy'
        if (!slot) continue
        if (slot.batch !== b || slot.index !== i || b.key !== key(slot.surface)) return 'Incorrect instance batch'
        if (slot.model.length !== 16 || !slot.model.every(Number.isFinite) || !slot.color.every(Number.isFinite)) return 'Invalid pose or colour'
        if (slot.visible && !(slot.surface.flags & QUERY_ONLY)) triangles += b.mesh.indices.length / 3
        active++
      }
    }
    if (active !== this.active || triangles !== this.triangles) return 'Incorrect live counts'
  }

  get stats() {
    return { instances: this.active, reserved: this.reserved, draws: this.batches.length, triangles: this.triangles, meshes: this.byShape.size }
  }

  private reindex() {
    this.drag?.invalidate()
    this.bodies.invalidate()
    this.links.invalidate()
    this.revision++
    let offset = 0, draw = 0
    for (const b of this.batches) {
      b.draw = draw++
      b.first = offset
      offset += b.capacity
    }
    this.reserved = offset
    this.resident = this.batches.length
    this.layoutChanged = false
  }

  private layout(port: ScenePort) {
    const insert: number[] = []
    const fresh = this.batches.slice(this.resident)
    for (const b of this.batches) {
      if (b.slots.length <= b.capacity) continue
      const capacity = reserve(b.slots.length)
      if (b.capacity) insert.push(b.first + b.capacity - 1, capacity - b.capacity)
      b.capacity = capacity
    }
    if (insert.length) port.grow(new Uint32Array(insert))
    if (fresh.length) {
      const bytes = packet(fresh, this.samples, this.shadow, mesh => {
        // Growth changes a row offset but preserves the mesh's draw ordinal.
        for (const b of this.byShape.get(mesh)!.values()) if (b.draw < this.resident) return b.draw
      })
      port.geometry(bytes, false, pages(fresh))
    }
    this.reindex()
  }

  private reclaim(port: ScenePort) {
    const keep = this.batches.filter(b => b.slots.length > b.free.length)
    if (!keep.length) {
      const batch = this.batch(CUBE, defaultSurface)
      batch.capacity = OPENING_ROWS
      batch.slots.length = batch.free.length = 0
      keep.push(batch)
    }
    this.reusable.clear()
    this.byShape.clear()
    for (const b of keep) {
      // Preserve draw order and slot references held by machines, picking and pending thumbnails.
      if (b.free.length) {
        const live: Instance<T>[] = []
        for (const slot of b.slots) if (slot) {
          slot.index = live.length
          live.push(slot)
        }
        b.slots = live
        b.free = []
      }
      b.capacity = b.slots.length ? reserve(b.slots.length) : OPENING_ROWS
      let variants = this.byShape.get(b.mesh)
      if (!variants) this.byShape.set(b.mesh, variants = new Map())
      variants.set(b.key, b)
    }
    port.geometry(packet(keep, this.samples, this.shadow, () => undefined), true, pages(keep))
    if (port.release_texture_pages) this.textures?.trim(port.release_texture_pages())
    this.batches = keep
    this.reindex()
    // The full packet already includes every staged pose.
    this.bodies.repacked()
    this.links.repacked()
    this.drag?.repacked()
    this.changedShapes.clear()
    this.shellRows = new Uint32Array(0)
    this.shellPoints = new Float32Array(0)
    this.vacated.clear()
    this.poses.reset(this.reserved)
    this.paints.reset(this.reserved)
    this.offsets.reset(this.reserved)
    this.compact = false
    this.vacantBytes = 0
  }

  /** Transfer only changed columns. A removed slot reused in the same edit never writes a hidden pose. */
  private shapes(port: ScenePort) {
    let rows = 0, n = 0
    for (const { mesh, draw } of this.changedShapes) {
      if (!(mesh instanceof ParcelMesh)) {
        port.deform(draw, mesh.vertices, new Float32Array(mesh.sphere))
        continue
      }
      if (this.shellRows.length < this.changedShapes.size) {
        this.shellRows = new Uint32Array(reserve(this.changedShapes.size))
        this.shellPoints = new Float32Array(this.shellRows.length * mesh.positions.length)
      }
      this.shellRows[rows++] = draw
      this.shellPoints.set(mesh.positions, n)
      n += mesh.positions.length
    }
    if (rows) port.shells(this.shellRows.subarray(0, rows), this.shellPoints.subarray(0, n))
    this.changedShapes.clear()
  }

  /** Leave sparse motion queued against the last editor draw. A pick or an
   * edit can then flush all intervening rows, including earlier rotations. */
  onlyMotion(frame: BoxFrame, mapped?: Uint8Array, sensors?: ReadonlySet<object>) {
    for (const slot of this.poses.items) if (!sensors?.has(slot)) return false
    return !this.compact && this.vacantBytes <= 8 * 1024 * 1024 && !this.layoutChanged &&
      !this.changedShapes.size && !this.vacated.size &&
      !this.paints.items.size && !this.offsets.items.size &&
      (!frame.count || this.bodies.boundTo(frame)) && this.links.coveredBy(mapped)
  }

  flush(port: ScenePort): void {
    const rebuild = this.compact || this.vacantBytes > 8 * 1024 * 1024
    this.rollers.flush(port, rebuild)
    if (rebuild) return this.reclaim(port)
    // Deformation requires a single resident row. An edit can add more
    // instances to the same batch before this flush grows its capacity.
    if (this.changedShapes.size) this.shapes(port)
    if (this.layoutChanged) this.layout(port)
    this.bodies.flush(port, rowOf)
    this.links.flush(port, rowOf)
    this.reusable.clear()
    const { poses, paints, offsets } = this
    this.drag?.flush(port, poses.items, rowOf)
    if (this.vacated.size) {
      for (const item of this.vacated) if (!item.batch.slots[item.index]) poses.items.add(item)
      this.vacated.clear()
    }
    if (poses.items.size) {
      const slots = poses.sorted()
      for (let i = 0; i < slots.length; i++) writePose(poses.floats, i * 20, slots[i]!)
      port.update(poses.indices.subarray(0, slots.length), poses.floats.subarray(0, 20 * slots.length))
      poses.items.clear()
    }
    if (paints.items.size) {
      const slots = paints.sorted()
      for (let i = 0; i < slots.length; i++) writeSurface(paints.values, i * 4, slots[i]!.surface)
      port.materials(paints.indices.subarray(0, slots.length), paints.values.subarray(0, 4 * slots.length))
      paints.items.clear()
    }
    if (offsets.items.size) {
      const slots = offsets.sorted()
      for (let i = 0; i < slots.length; i++) offsets.values[i] = slots[i]!.surface.light
      port.fabric(offsets.indices.subarray(0, slots.length), offsets.values.subarray(0, slots.length))
      offsets.items.clear()
    }
  }
}
