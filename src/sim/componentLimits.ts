import type { ComponentOp } from '../core/parts/componentProgram'
import type { ParamValue } from '../core/parts/partApi'
import type { RigJoint } from '../core/parts/partPackage'
import { jointLimits, type RigParams } from '../core/rig/rigPose'

/** Check every drive against its joint's travel in this placement, since a rig would clamp the joint while the drive
 *  reports its own position. A servo drive also gets the joint's limits and maximum speed. An unknown joint is left
 *  to the part's validation, which can point at the name. */
export function bindComponentLimits(components: readonly ComponentOp[], joints: readonly RigJoint[], params: Record<string, ParamValue>): void {
  for (const op of components) {
    if (op.kind === 'servoDrive') {
      const joint = joints.find(j => j.name === op.servo)
      if (!joint?.servo) continue
      const { maxVelocity, modulo } = joint.servo
      if (joint.mimic || (op.velocity && !modulo))
        throw Error(`Servo "${op.servo}" needs its own joint, and runTagParam needs one that wraps`)
      const [min, max] = jointLimits(joint, params as RigParams)
      op.motion = { min, max, maxVelocity, wraps: !!modulo }
      continue
    }
    if (op.kind === 'positionDrive') {
      const joint = joints.find(j => j.name === op.axis)
      if (!joint) continue
      const [lo, hi] = jointLimits(joint, params as RigParams)
      if (joint.mimic || op.min < lo || op.max > hi)
        throw Error(`Position drive for joint "${op.axis}" requires independent travel within its limits [${lo}, ${hi}]`)
      continue
    }
    if (op.kind !== 'jointActuator' || !op.positionTag) continue
    const joint = joints.find(j => j.name === op.joint)
    if (!joint) continue
    if (joint.mimic) throw Error(`Joint "${op.joint}" follows "${joint.mimic.joint}" and cannot provide actuator position feedback`)
    const [lo, hi] = jointLimits(joint, params as RigParams)
    if (Math.min(0, op.stroke) < lo || Math.max(0, op.stroke) > hi)
      throw Error(`Position feedback for joint "${op.joint}" requires travel from 0 to ${op.stroke} within its limits [${lo}, ${hi}]`)
  }
}
