import { qApply, qMul, type Vec3, type Quat } from '../core/rig/rigPose'
import type { ContactModule } from './contactModule'
import type { GripTool } from './worldTypes'
import { FACET_STRIDE, type DriveTable } from './conveyorContacts'

export type Primitive = 'box' | 'cylinder' | 'capsule' | 'hull' | 'ball'
const geometry = { box: 0, cylinder: 1, capsule: 2, hull: 3, ball: 4 }
export interface Piece {
  kind: Primitive
  half: Vec3
  pos?: Vec3
  quat?: Quat
  facet?: number
  points?: readonly { x: number; y: number; z: number }[]
}
export type Shape = readonly Piece[]
type Motion = 'fixed' | 'dynamic' | 'kinematic'
const motion = { fixed: 0, dynamic: 1, kinematic: 2 }
const joints = { fixed: 0, hinge: 1, slide: 2, ball: 3 }

export interface JointSpec {
  kind: keyof typeof joints
  parent: number
  child: number
  /** The two anchors in body-local coordinates, with X along the free axis. */
  frames: readonly [{ position: Vec3; rotation: Quat }, { position: Vec3; rotation: Quat }]
  limits?: readonly [number, number]
  collide?: boolean
}

export interface JointMotor {
  target: number
  speed: number
  stiffness: number
  damping: number
  effort: number
}

export interface BodySpec {
  kind: Motion
  shape: Shape
  position: Vec3
  rotation: Quat
  friction: number
  mass?: number
  restitution?: number
  layer?: number
}

const origin: Vec3 = [0, 0, 0]
const identity: Quat = [0, 0, 0, 1]

export function appendShape(target: Piece[], shape: Shape, position: Vec3, rotation: Quat): void {
  for (const piece of shape) {
    const offset = qApply(rotation, piece.pos ?? origin)
    target.push({ ...piece, pos: [position[0] + offset[0], position[1] + offset[1], position[2] + offset[2]],
      quat: qMul(rotation, piece.quat ?? identity) })
  }
}

export interface ContactHit {
  id: number
  distance: number
  normal: Vec3
  point: Vec3
}

function v(a: Float32Array, at: number): Vec3 {
  return [a[at]!, a[at+1]!, a[at+2]!]
}

export class Body {
  constructor(readonly system: RigidWorld, readonly id: number, public layer: number,
    public friction: number, readonly shape: Shape) {}

  get position(): Vec3 { return v(this.system.state(this.id), 0) }
  get rotation(): Quat {
    const state = this.system.state(this.id)
    return [state[3]!, state[4]!, state[5]!, state[6]!]
  }
  get linear(): Vec3 { return v(this.system.state(this.id), 7) }
  get angular(): Vec3 { return v(this.system.state(this.id), 10) }
  get center(): Vec3 { return v(this.system.state(this.id), 13) }
  get mass() { return this.system.state(this.id)[16]! }
  get active() { return this.system.active(this.id) }
  get bounds() { return this.system.bounds(this.id) }
  setFriction(value: number): void {
    if (this.friction !== value) this.system.change(this.id, 5, this.friction = value)
  }
  setLayer(layer: number): void {
    if (this.layer !== layer) this.system.change(this.id, 4, this.layer = layer)
  }
}

export class InvalidBody extends Error {}

interface MotionRow { key: number; local: { p: Vec3; q: Quat } | null }

interface ShellSpec {
  position: readonly number[]; rotation: readonly number[]; velocity: readonly number[]; spin: readonly number[]
  mass: number; friction: number; layer: number; radius: number
}

export class RigidWorld {
  readonly world: number
  private readonly registry = new Map<number, Body>()
  private released = false
  private table?: DriveTable
  private slots = 0

  private readonly limit: number

  constructor(readonly module: ContactModule, raw = false, capacity?: { reserve?: number; limit?: number }) {
    this.limit = Math.min(module.body_limit(), capacity?.limit ?? Infinity)
    this.world = module.create_world(+raw, Math.min(capacity?.reserve ?? 0, this.limit))
  }

  get transported() { return this.module.transported(this.world) }

  get activeCount() { return this.module.active_count(this.world) }

  get full() { return this.registry.size >= this.limit }
  get count() { return this.registry.size }
  body(id: number) { return this.registry.get(id) }

  private buffer(length: number): Float32Array {
    const ptr = this.module.scratch(this.world, length)
    return new Float32Array(this.module.memory.buffer, ptr, length)
  }

  add(spec: BodySpec): Body {
    if (this.full) throw new InvalidBody('Physics body table full')
    let n = 12 + 13 * spec.shape.length
    for (const p of spec.shape) if (p.points) n += 3 * p.points.length
    const r = this.buffer(n)
    const layer = spec.layer ?? (spec.kind === 'fixed' ? 0 : 1)
    r.set(spec.position)
    r.set(spec.rotation, 3)
    r[7] = motion[spec.kind]
    r[8] = layer
    r[9] = spec.friction
    r[10] = spec.restitution ?? 0
    r[11] = spec.mass ?? 0
    let at = 12
    for (const piece of spec.shape) {
      r.set(piece.pos ?? origin, at)
      r.set(piece.quat ?? identity, at + 3)
      r[at + 7] = piece.facet ?? 0
      r[at + 8] = geometry[piece.kind]
      r.set(piece.half, at + 9)
      r[at + 12] = piece.points?.length ?? 0
      at += 13
      if (piece.points) for (const p of piece.points) {
        r[at++] = p.x
        r[at++] = p.y
        r[at++] = p.z
      }
    }
    this.module.capturePlacement?.(spec.position, spec.rotation)
    const id = this.module.add_body(this.world, spec.shape.length) >>> 0
    if (id === 0) throw new InvalidBody('Invalid collision geometry or mass')
    const body = new Body(this, id, layer, spec.friction, spec.shape)
    this.registry.set(id, body)
    return body
  }

  private shellData(spec: ShellSpec, length: number) {
    if (this.full) throw new InvalidBody('Physics body table full')
    const data = this.buffer(17 + length)
    data.set(spec.position)
    data.set(spec.rotation, 3)
    data.set(spec.velocity, 7)
    data.set(spec.spin, 10)
    data.set([spec.mass, spec.friction, spec.layer, spec.radius], 13)
    return data
  }
  private shellBody(id: number, spec: ShellSpec): Body {
    this.module.capturePlacement?.(spec.position, spec.rotation)
    if (!id) throw new InvalidBody('Invalid deformable surface or mass')
    const body = new Body(this, id, spec.layer, spec.friction, [])
    this.registry.set(id, body)
    return body
  }
  addParcel(spec: ShellSpec & { vertices: Float32Array; triangles: Uint32Array }): Body {
    const data = this.shellData(spec, spec.vertices.length + spec.triangles.length)
    data.set(spec.vertices, 17)
    data.set(spec.triangles, 17 + spec.vertices.length)
    return this.shellBody(this.module.add_parcel(this.world, spec.vertices.length / 3, spec.triangles.length / 3) >>> 0, spec)
  }
  /** The solver builds the bag's mesh from its half size and fill. */
  addBag(spec: ShellSpec & { half: readonly number[]; fill: number }): Body {
    this.shellData(spec, 4).set([...spec.half, spec.fill], 17)
    return this.shellBody(this.module.add_bag(this.world) >>> 0, spec)
  }
  /** Hold a bag by the film that a tool covers. Later poses of the body move the grip. */
  holdBag(id: number, tool: GripTool): boolean {
    this.buffer(13).set([...tool.pos, ...tool.quat, ...tool.half, ...tool.offset])
    return !!this.module.hold_bag(this.world, id)
  }
  /** Borrow until a physics change or heap growth. */
  borrowMeshes(boxes: ReadonlySet<{ body: Body }>, stride: number): Float32Array {
    const n = boxes.size
    const data = this.buffer(n)
    const ids = new Uint32Array(data.buffer, data.byteOffset, n)
    let i = 0
    for (const box of boxes) ids[i++] = box.body.id
    const ptr = this.module.parcel_positions(this.world, n, stride)
    if (!ptr) throw Error('Unexpected parcel surface')
    return new Float32Array(this.module.memory.buffer, ptr, n * stride)
  }
  readMesh(id: number, out: Float32Array, local = false): Float32Array {
    const data = this.buffer(out.length)
    if (!this.module.parcel_mesh(this.world, id, out.length, +local)) throw Error('Unexpected mesh or rigid body')
    out.set(data)
    return out
  }
  writeMesh(id: number, positions: Float32Array) {
    this.buffer(positions.length).set(positions)
    if (!this.module.parcel_mesh(this.world, id, positions.length, 2)) throw Error('Unexpected mesh or rigid body')
  }
  get collisionPasses() { return this.module.collision_passes(this.world) }

  connect(spec: JointSpec) {
    const r = this.buffer(16)
    for (let i = 0; i < 2; i++) {
      r.set(spec.frames[i]!.position, 7 * i)
      r.set(spec.frames[i]!.rotation, 7 * i + 3)
    }
    if (spec.limits) r.set(spec.limits, 14)
    const flags = (spec.limits ? 1 : 0) | (spec.collide ? 2 : 0)
    const id = this.module.add_joint(this.world, spec.parent, spec.child, joints[spec.kind], flags) >>> 0
    if (!id) throw new InvalidBody('Invalid joint endpoints, frames or limits')
    return id
  }
  driveJoint(id: number, motor: JointMotor | null) {
    if (motor) this.buffer(5).set([motor.target, motor.speed, motor.stiffness, motor.damping, motor.effort])
    return !!this.module.drive_joint(this.world, id, !!motor)
  }
  jointPosition(id: number): number | undefined {
    const value = this.module.joint_position(this.world, id)
    return Number.isFinite(value) ? value : undefined
  }
  disconnect(id: number) { return !!this.module.remove_joint(this.world, id) }

  remove(body: Body): void {
    if (this.registry.get(body.id) !== body) return
    this.module.remove_body(this.world, body.id)
    this.registry.delete(body.id)
  }

  /** Borrowed until the next command. */
  state(id: number): Float32Array {
    if (!this.module.body_state(this.world, id)) throw new Error('Retired body ' + id)
    return this.buffer(17)
  }

  bounds(id: number): Float32Array {
    if (!this.module.bounds(this.world, id)) throw new Error('Retired body ' + id)
    return this.buffer(6).slice()
  }

  active(id: number): boolean { return !!this.module.active(this.world, id) }

  change(id: number, op: number, value = 0): void {
    if (!this.module.change(this.world, id, op, value)) throw new Error('Invalid command for body ' + id)
  }

  canSetMass(id: number) { return !!this.module.change(this.world, id, 12, 0) }
  setMass(id: number, kg: number) { return !!this.module.change(this.world, id, 11, kg) }
  wake(id: number) { this.change(id, 0) }
  sleep(id: number) { this.change(id, 1) }
  enable(id: number, enabled: boolean) { this.change(id, 10, +enabled) }
  gravity(id: number, scale: number) { this.change(id, 2, scale) }
  mode(id: number, kind: Motion | 'pinned') { this.change(id, 3, kind === 'pinned' ? 3 : motion[kind]) }

  place(id: number, position: Vec3 | null, rotation: Quat | null): void {
    const r = position && rotation ? this.buffer(7) : this.state(id)
    if (position) r.set(position)
    if (rotation) r.set(rotation, 3)
    this.change(id, 6)
  }

  velocity(id: number, linear: Vec3, angular: Vec3 = origin): void {
    const r = this.buffer(6)
    r.set(linear)
    r.set(angular, 3)
    this.change(id, 7)
  }

  impulse(id: number, value: Vec3) {
    this.buffer(3).set(value)
    this.change(id, 8)
  }

  torqueImpulse(id: number, value: Vec3) {
    this.buffer(3).set(value)
    this.change(id, 9)
  }
  move(id: number, position: Vec3, rotation: Quat): void {
    const data = this.buffer(8)
    new Uint32Array(data.buffer, data.byteOffset, 1)[0] = id
    data.set(position, 1)
    data.set(rotation, 4)
    if (!this.module.targets(this.world, 1)) throw Error('Invalid kinematic pose')
  }

  targets(rows: Float32Array, count: number): void {
    this.buffer(count * 8).set(rows.subarray(0, count * 8))
    if (!this.module.targets(this.world, count)) throw Error('Invalid kinematic pose')
  }

  reserveDrives(count: number) {
    this.slots = count
    this.table = undefined
    const table = this.drives
    table.writes.fill(1)
    return table.values
  }
  get drives(): DriveTable {
    if (!this.table?.values.byteLength) {
      const m = this.module
      const ptr = m.facets(this.world, this.slots)
      const values = new Float64Array(m.memory.buffer, ptr, this.slots * FACET_STRIDE)
      const writes = new Uint8Array(m.memory.buffer, m.drive_writes(this.world), this.slots)
      this.table = { values, writes }
    }
    return this.table
  }
  editDrive(slot: number): Float64Array {
    const { values, writes } = this.drives
    writes[slot] = 1
    return values.subarray(slot * FACET_STRIDE, (slot + 1) * FACET_STRIDE)
  }

  floor(id: number) { this.module.floor_body(this.world, id) }
  deck(id: number, base: number, count: number) { this.module.deck(this.world, id, base, count) }
  seam(a: number, b: number) { this.module.seam(this.world, a, b) }
  step(dt: number): number { return this.module.step(this.world, dt) }
  touching(a: number, b: number) { return !!this.module.touching(this.world, a, b) }

  /** Write the new row order directly into solver memory. Joined products name the same body. */
  private track(boxes: readonly MotionRow[]) {
    const count = boxes.length
    const span = this.buffer(2 * count)
    const keys = new Uint32Array(span.buffer, span.byteOffset, span.length)
    let members = 0
    for (let row = 0; row < count; row++) {
      const box = boxes[row]!
      keys[row] = box.key
      if (box.local) keys[count + members++] = row
    }
    const ptr = this.module.track(this.world, count, members)
    if (!members) return
    // Tracking can grow memory and detach keys. Read membership from the source again.
    const local = new Float64Array(this.module.memory.buffer, ptr, members * 7)
    let offset = 0
    for (let row = 0; row < count; row++) {
      const pose = boxes[row]!.local
      if (!pose) continue
      const { p, q } = pose
      local[offset++] = p[0]
      local[offset++] = p[1]
      local[offset++] = p[2]
      local[offset++] = q[0]
      local[offset++] = q[1]
      local[offset++] = q[2]
      local[offset++] = q[3]
    }
  }

  sample(boxes: readonly MotionRow[], rebuild: boolean, poses: Float32Array, changed: Uint32Array,
    supplied?: readonly { row: number; pose: Float32Array }[],
  ): number {
    const m = this.module
    const count = boxes.length
    if (rebuild) this.track(boxes)
    if (supplied?.length) {
      const ptr = m.supplied_poses(this.world, supplied.length)
      const span = new Float32Array(m.memory.buffer, ptr, supplied.length * 8)
      const rows = new Uint32Array(span.buffer, ptr, span.length)
      for (let i = 0; i < supplied.length; i++) {
        rows[i * 8] = supplied[i]!.row
        span.set(supplied[i]!.pose, i * 8 + 1)
      }
    }
    const n = m.sample(this.world, supplied?.length ?? 0)
    if (n < 0) throw Error('A retired body is still in the cargo snapshot')
    changed.set(new Uint32Array(m.memory.buffer, m.changed(this.world), n + 1))
    if (n || rebuild) {
      const source = new Float32Array(m.memory.buffer, m.poses(this.world), count * 7)
      if (rebuild || n * 8 >= count) poses.set(source)
      else for (let i = 0; i < n; i++) {
        const from = changed[i]! * 7
        for (let p = from; p < from + 7; p++) poses[p] = source[p]!
      }
    }
    return n
  }

  /** Resolve both pointers before taking views. The first read after growth may replace memory.buffer. */
  motionColumns(count: number) {
    const m = this.module
    const p = m.positions(this.world)
    const q = m.rotations(this.world)
    const memory = m.memory.buffer
    return { positions: new Float32Array(memory, p, count * 3), quats: new Float32Array(memory, q, count * 4) }
  }

  overlaps(lo: Vec3, hi: Vec3): Uint32Array {
    const input = this.buffer(6)
    input.set(lo)
    input.set(hi, 3)
    const out = this.buffer(this.module.overlaps(this.world))
    return new Uint32Array(out.buffer, out.byteOffset, out.length).slice()
  }

  private hits(n: number): ContactHit[] {
    const r = this.buffer(n * 8)
    const bits = new Uint32Array(r.buffer, r.byteOffset, r.length)
    const hits: ContactHit[] = []
    for (let i = 0; i < r.length; i += 8) hits.push({ id: bits[i]!, distance: r[i + 1]!, normal: v(r, i + 2), point: v(r, i + 5) })
    return hits
  }

  normalImpulses(id: number): { id: number; impulse: number; normal: Vec3 }[] {
    const r = this.buffer(this.module.normal_impulses(this.world, id) * 5)
    const bits = new Uint32Array(r.buffer, r.byteOffset, r.length)
    const hits = []
    for (let i = 0; i < r.length; i += 5) hits.push({ id: bits[i]!, impulse: r[i + 1]!, normal: v(r, i + 2) })
    return hits
  }
  contacts(id: number, gap: number, surface: 'physical' | 'authored' = 'physical', support = 0) {
    return this.hits(this.module.contacts(this.world, id, gap, surface === 'authored', support))
  }

  ray(from: Vec3, direction: Vec3, length: number, exclude: number[] = []): ContactHit | undefined {
    const r = this.buffer(6 + exclude.length)
    r.set(from)
    r.set(direction, 3)
    if (exclude.length) new Uint32Array(r.buffer, r.byteOffset + 24, exclude.length).set(exclude)
    return this.hits(this.module.ray(this.world, length, exclude.length))[0]
  }

  sweep(kind: Exclude<Primitive, 'hull'>, half: Vec3, from: Vec3, rotation: Quat, direction: Vec3, length: number, exclude = 0) {
    const r = this.buffer(13)
    r.set(from)
    r.set(rotation, 3)
    r.set(half, 7)
    r.set(direction, 10)
    return this.hits(this.module.sweep(this.world, geometry[kind], length, exclude))[0]
  }

  checkpoint(cargo: readonly MotionRow[] = []) {
    const moving = new Set(cargo.map(row => row.key))
    const fixed = Array.from(this.registry.keys()).filter(id => !moving.has(id))
    const bodies = Array.from(moving, id => {
      const { layer, friction, shape } = this.registry.get(id)!
      return { id, layer, friction, shape }
    })
    const m = this.module
    const saved = m.fork_world(this.world)
    const slots = this.slots
    let disposed = false
    return {
      restore(target: RigidWorld, initial: readonly MotionRow[] = []) {
        if (disposed || target.module !== m) throw Error('Invalid contact checkpoint')
        // Keep handles referenced by rigs. A join can replace several initial bodies with one.
        const replace = new Set(initial.map(row => row.key))
        if (target.count !== fixed.length + replace.size || fixed.some(id => replace.has(id) || !target.body(id)))
          throw Error('Physics checkpoint layout mismatch')
        m.restore_world(target.world, saved)
        for (const id of replace) target.registry.delete(id)
        for (const { id, layer, friction, shape } of bodies)
          target.registry.set(id, new Body(target, id, layer, friction, shape))
        target.slots = slots
        target.table = undefined
      },
      dispose() {
        if (!disposed) m.free_world(saved)
        disposed = true
      },
    }
  }

  dispose(): void {
    if (!this.released) this.module.free_world(this.world)
    this.registry.clear()
    this.released = true
  }
}
