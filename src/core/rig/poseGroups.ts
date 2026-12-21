import type { RigGeometry } from '../parts/partPackage'
import { composePartWorldInPlace, type Quat, type Vec3, rigPoseBuffer, rigWorldPosesInto, type RigParams, type SubPose } from './rigPose'

type Joints = Record<string, number>

function same(a: RigParams, b: RigParams) {
  if (a === b) return true
  for (const k in b) if (!Object.is(a[k], b[k]) || !Object.hasOwn(a, k)) return false
  for (const k in a) if (!Object.hasOwn(b, k)) return false
  return true
}

function empty(subs?: Record<string, SubPose>) {
  for (const k in subs) if (Object.hasOwn(subs, k)) return false
  return true
}

/** Copied before world placement. A different stroke on one actuator never changes its neighbours. */
export class LocalPoseGroup {
  shared = false
  local?: Float64Array
  private joints?: Joints

  constructor(private readonly geo: RigGeometry, readonly params: RigParams, readonly scale: number,
    readonly incline: number) {}

  resolve(out: Float64Array, joints: Joints, subs?: Record<string, SubPose>, origin?: Vec3, orientation?: Quat) {
    const { geo, scale, params, incline } = this
    if (!this.shared || !empty(subs)) return rigWorldPosesInto(out, geo, joints, subs, scale, params, incline, origin, orientation)
    const local = this.local ??= rigPoseBuffer(geo)
    if (!this.joints || !same(this.joints, joints)) {
      rigWorldPosesInto(local, geo, joints, undefined, scale, params, incline)
      this.joints = Object.isFrozen(joints) ? joints : { ...joints }
    }
    out.set(local)
    if (origin && orientation) composePartWorldInPlace(out, origin, orientation)
    return out
  }
}

/** Equipment is usually installed in runs. Check one candidate per rig at attachment time. */
export class PoseGroups {
  private readonly last = new WeakMap<RigGeometry, LocalPoseGroup>()

  bind(geo: RigGeometry | undefined, params: RigParams, scale: number, incline: number) {
    if (!geo?.joints.length) return
    const group = this.last.get(geo)
    if (group && Object.is(group.scale, scale) && Object.is(group.incline, incline) && same(group.params, params)) {
      group.shared = true
      return group
    }
    const next = new LocalPoseGroup(geo, params, scale, incline)
    this.last.set(geo, next)
    return next
  }
}
