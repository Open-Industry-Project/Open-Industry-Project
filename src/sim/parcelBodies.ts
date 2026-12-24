import type { Body, RigidWorld } from './rigidWorld'
import { PARCEL_VERTICES } from '../core/parcelMesh'
import type { CargoDeformation } from '../core/frame'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { destroyBody } from './bodyFactory'
import { LAYER_MOVING } from './layers'
import { createSoftParcel } from './softParcel'
import type { GripTool, LiveBox } from './worldTypes'

/** A hold or joined load needs a rigid transform. Keep the cargo id and
 * restore a fresh shell at the release pose on the next free step.
 * A bag in a gripper is the exception. It stays soft and hangs from the tool. */
export class ParcelBodies {
  private readonly loose = new Set<LiveBox>()
  private readonly constrained = new Set<LiveBox>()
  private points?: Float32Array
  private views?: CargoDeformation[]

  constructor(
    private readonly bodies: RigidWorld,
    private readonly rigid: (box: LiveBox, pos: Vec3, rot: Quat, velocity: Vec3, spin: Vec3) => Body | null,
    private readonly rebound: (box: LiveBox) => void,
  ) {}

  get active(): boolean { return this.loose.size !== 0 }
  get any(): boolean { return this.active || this.constrained.size !== 0 }

  add(box: LiveBox): void {
    box.soft = true
    this.loose.add(box)
    this.invalidate()
  }

  remove(box: LiveBox): void {
    if (this.loose.delete(box)) this.invalidate()
    this.constrained.delete(box)
  }

  /** Let a tool carry a free bag by the film it touches. */
  hang(box: LiveBox, tool: GripTool): boolean {
    if (box.bagFill === undefined || !this.loose.has(box) || !this.bodies.holdBag(box.body.id, tool)) return false
    this.invalidate()
    return true
  }

  take(box: LiveBox): void {
    if (!box.soft) return
    this.replace(box, false)
    this.loose.delete(box)
    this.constrained.add(box)
  }

  releaseFree(holders: ReadonlyMap<number, unknown>): void {
    if (!this.constrained.size) return
    for (const box of this.constrained) {
      if (box.unit || holders.has(box.id)) continue
      this.replace(box, true)
      this.constrained.delete(box)
      this.loose.add(box)
    }
  }

  private replace(box: LiveBox, soft: boolean): void {
    this.invalidate()
    const old = box.body
    const { position, rotation, linear, angular } = old
    destroyBody(this.bodies, old)
    const body = soft
      ? createSoftParcel(this.bodies, [box.hx, box.hy, box.hz], box.mass, position, rotation, box.friction, LAYER_MOVING, linear, angular, box.bagFill)
      : this.rigid(box, position, rotation, linear, angular)
    if (!body) throw Error('Unable to replace the body for parcel ' + box.id)
    box.soft = soft
    box.body = body
    box.key = body.id
    this.rebound(box)
  }

  invalidate(): void {
    this.points = undefined
    this.views = undefined
  }

  private vertices(): Float32Array {
    if (!this.points?.byteLength) {
      this.points = this.bodies.borrowMeshes(this.loose, PARCEL_VERTICES * 3)
    }
    return this.points
  }

  private rows(points: Float32Array): CargoDeformation[] {
    const out: CargoDeformation[] = []
    const stride = PARCEL_VERTICES * 3
    for (const box of this.loose) {
      const i = out.length * stride
      out.push({ id: box.id, positions: points.subarray(i, i + stride) })
    }
    return out
  }

  /** A heap resize detaches the views even when the shell itself hasn't moved. */
  borrow(): CargoDeformation[] {
    if (!this.views?.[0]?.positions.byteLength) this.views = this.rows(this.vertices())
    return this.views
  }

  /** A retained frame owns one transferable buffer for all its shells. */
  takeFrame(): CargoDeformation[] {
    return this.rows(this.vertices().slice())
  }
}
