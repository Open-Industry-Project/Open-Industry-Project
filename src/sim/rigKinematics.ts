import { qFromAxisAngle, type Vec3, rigPoseBuffer, rigWorldPosesInto } from '../core/rig/rigPose'
import { PoseGroups, type LocalPoseGroup } from '../core/rig/poseGroups'
import type { RigInstance } from './worldTypes'

export class RigKinematics {
  private readonly groups = new PoseGroups()
  bind(rig: RigInstance): void {
    rig.rootQuat ??= qFromAxisAngle([0, 1, 0], rig.rotationY)
    rig.poseGroup = this.groups.bind(rig.geo, rig.params, rig.scale, rig.inclineRad)
  }
}

/** Resolve the applied snapshot, including a film web's first request on a
 * rig with no physical links. Later drives refresh any requested buffer. */
export function resolveRigPoses(rig: RigInstance): Float64Array {
  return writeAppliedPoses(rig, rig.poseBuf ??= rigPoseBuffer(rig.geo), rig.poseGroup)
}

export type RigPoseSource = Pick<RigInstance, 'geo' | 'params' | 'scale' | 'inclineRad' | 'applied' | 'pos' | 'rootQuat' | 'poseBuf'>

/** A reader of visual links can supply its own storage without activating
 * physics work on a rig that has no bodies. */
export function writeAppliedPoses(rig: RigPoseSource, poses: Float64Array, group?: LocalPoseGroup): Float64Array {
  const { geo, scale, params, inclineRad } = rig
  const { joints, subPoses, rx, ry, rz, yaw, mobile } = rig.applied!
  const q = mobile ? qFromAxisAngle([0, 1, 0], yaw) : rig.rootQuat!
  const origin: Vec3 = mobile ? [rx, ry, rz] : rig.pos
  return group
    ? group.resolve(poses, joints, subPoses, origin, q)
    : rigWorldPosesInto(poses, geo, joints, subPoses, scale, params, inclineRad, origin, q)
}
