import { CargoGeometry, quatAt, vecAt } from '../core/cargoGeometry'
import type { RigLink } from '../core/parts/partPackage'
import { linkCollisionBox, resolvedGrabReach, resolvedGrabZone, shapeHalfExtents } from '../core/rig/rigPose'
import type { Quat, Vec3, resolvedGripTakes } from '../core/rig/rigPose'
import type { BodyHolds } from './bodyHolds'
import { GRID_MIN_ROWS, type CargoRegistry } from './cargoRegistry'
import { writeCargoRow } from './cargoSensing'
import type { BodyHolder, GripTool, LiveBox, RigInstance } from './worldTypes'

type Pose = { pos: Vec3; quat: Quat }
type Takes = NonNullable<ReturnType<typeof resolvedGripTakes>>
type GripRig = Pick<RigInstance, 'grips' | 'settleSteps'>

// Matches grip_action in cargo-geometry/src/grips.rs.
export const GripAction = { idle: 0, seek: 1, carry: 2, open: 3 } as const

function header(d: Float64Array, frame: Pose, seat?: Takes): void {
  d.set(frame.pos)
  d.set(frame.quat, 3)
  if (seat) {
    d.set(seat.at, 7)
    d.set(seat.quat, 10)
  }
}

/** The box a tool grips with, at its place in the world. */
export function gripTool(link: RigLink, rig: Pick<RigInstance, 'params' | 'scale'>, frame: Pose): GripTool {
  const zone = resolvedGrabZone(link, rig.params)
  const scaled = (v: readonly number[]): Vec3 => [v[0]! * rig.scale, v[1]! * rig.scale, v[2]! * rig.scale]
  return { ...frame, half: scaled(zone?.half ?? shapeHalfExtents(link.shape, linkCollisionBox(link))), offset: scaled(zone?.offset ?? [0, 0, 0]) }
}

/** Each world owns a slot table of captured loads and empty latches. */
export class GripState {
  private readonly geometry = new CargoGeometry()
  private readonly waiting = new WeakMap<GripRig, boolean>()
  private batch = new Float64Array(0)

  checkpoint(slot: number): Float64Array {
    return this.geometry.data(this.geometry.wasm.grip_checkpoint(slot)).slice()
  }

  restore(record: Float64Array): number {
    this.geometry.data(record.length).set(record)
    return this.geometry.wasm.grip_restore()
  }

  /** A restored rig has no cached decision until it first settles or polls. */
  needsCargo(rig: RigInstance): boolean {
    if (!this.waiting.has(rig)) this.plan(rig, new Set(Object.keys(rig.rec.grips ?? {})), true)
    return this.waiting.get(rig)!
  }

  /** Pairs of action and reach, in command order. Pickup and follow reuse the
   * geometry column, so keep the current rig's plan until the next batch. */
  plan(rig: RigInstance, names: ReadonlySet<string>, cargo: boolean): Float64Array {
    const d = this.geometry.data(names.size * 2)
    let i = 0
    for (const name of names) {
      d[i++] = rig.grips.get(name) ?? 0
      d[i++] = Number(rig.rec.grips?.[name] === true)
    }
    this.waiting.set(rig, !!this.geometry.wasm.grip_plan(cargo))
    if (this.batch.length < d.length) this.batch = new Float64Array(d.length)
    this.batch.set(d)
    return this.batch
  }

  /** A transfer can empty a different hand later in the current batch. */
  invalidated(rig: GripRig): boolean { return !this.waiting.has(rig) }

  pickup(cargo: CargoRegistry, holders: ReadonlyMap<number, BodyHolder>, frame: Pose,
    link: RigLink, rig: Pick<RigInstance, 'params' | 'scale'>): LiveBox[] {
    const zone = resolvedGrabZone(link, rig.params)
    const snap = cargo.stepSnapshot()
    if (!zone && cargo.boxes.length >= GRID_MIN_ROWS) cargo.ensureRowGrid()
    const volume = this.geometry.data(13)
    header(volume, frame)
    volume.set(zone?.half ?? shapeHalfExtents(link.shape, linkCollisionBox(link)), 7)
    if (zone) volume.set(zone.offset, 10)
    const reach = this.geometry.wasm.grip_volume(!!zone, rig.scale, zone ? 0 : resolvedGrabReach(link, rig.params), cargo.maxRowRadius)
    const radius = volume[7]!
    const [x, , z] = frame.pos
    const near = cargo.rowsNear(x - reach, z - reach, x + reach, z + reach)
    const rows = near?.length ?? cargo.boxes.length
    const d = this.geometry.data(13 + rows * 11)
    let at = 13
    for (let k = 0; k < rows; k++) {
      const i = near ? near[k]! : k
      const box = cargo.boxes[i]
      if (!box || holders.has(box.id)) continue
      at = writeCargoRow(d, at, snap, i, box)
    }
    this.geometry.data(at)
    const n = this.geometry.wasm.pickup(!!zone, radius)
    return Array.from(d.subarray(0, n), (i) => cargo.boxes[i]!)
  }

  select(candidates: LiveBox[], frame: Pose, seat: Takes, scale: number): LiveBox[] {
    const d = this.geometry.data(17 + candidates.length * 10)
    header(d, frame, seat)
    const limit = seat.maxTurn
    if (typeof limit === 'number') d[14] = limit
    else if (limit) d.set(limit, 14)
    let i = 17
    for (const box of candidates) {
      d.set(box.body.position, i)
      d.set(box.body.rotation, i + 3)
      d[i + 7] = box.id
      d[i + 8] = Number(box.product === seat.part)
      d[i + 9] = Number(!!box.unit)
      i += 10
    }
    const turns = typeof limit === 'number' ? 1 : limit ? 3 : 0
    const selected = this.geometry.wasm.grip_select(scale, seat.reach ?? Infinity, turns)
    return selected < 0 ? [] : [candidates[selected]!]
  }

  /** The returned fork faces are valid until the next grip command. */
  capture(rig: RigInstance, name: string, boxes: LiveBox[], frame: Pose, seat: Takes | null): Float64Array {
    const size = 14 + boxes.length * 15
    const d = this.geometry.data(size)
    header(d, frame, seat ?? undefined)
    let i = 14
    for (const box of boxes) {
      d.set(box.body.position, i)
      d.set(box.body.rotation, i + 3)
      d[i + 7] = box.id
      d[i + 8] = Number(!!box.unit)
      if (box.unit) d.set(box.body.bounds, i + 9)
      else {
        d[i + 9] = box.hx
        d[i + 10] = box.hy
        d[i + 11] = box.hz
      }
      i += 15
    }
    rig.grips.set(name, this.geometry.wasm.grip_capture(rig.scale, seat?.snap === true))
    // Even a parked hand must apply a snapped pose on the next step.
    rig.settleSteps = 0
    return this.geometry.data(size).subarray(0, boxes.length)
  }

  follow(slot: number, frame: Pose, holds: Pick<BodyHolds, 'setGrabbedPose'>): void {
    header(this.geometry.data(7), frame)
    const count = this.geometry.wasm.grip_follow(slot)
    const d = this.geometry.data(count * 8)
    for (let i = 0; i < d.length; i += 8) holds.setGrabbedPose(d[i + 7]!, vecAt(d, i), quatAt(d, i + 3))
  }

  release(rig: GripRig, name: string, taken: boolean, holds: Pick<BodyHolds, 'drop'>): void {
    const slot = rig.grips.get(name)
    if (slot === undefined) return
    const count = this.geometry.wasm.grip_release(slot, taken)
    if (taken) {
      this.waiting.delete(rig)
      rig.settleSteps = 0
    } else rig.grips.delete(name)
    for (const id of this.geometry.data(count)) holds.drop(id)
  }

  forget(rig: GripRig, name: string, id: number): void {
    const slot = rig.grips.get(name)
    if (slot === undefined) return
    if (!this.geometry.wasm.grip_forget(slot, id)) rig.grips.delete(name)
    this.waiting.delete(rig)
    rig.settleSteps = 0
  }
}
