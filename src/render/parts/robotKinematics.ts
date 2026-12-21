import type { Vec3 } from '../../core/rig/rigPose'
import { rustRobotFk, rustSegmentBoxDistance } from '../scene/sceneMeshKernel'

export function robotForwardKinematics(
  angles: readonly number[],
  position: readonly [number, number, number] = [0, 0, 0],
  rotationYRad = 0,
  scale = 1,
) {
  return rustRobotFk(angles, position, rotationYRad, scale)
}

export function pointBoxDistance(p: Vec3, min: Vec3, max: Vec3): number {
  return Math.hypot(...p.map((v, i) => Math.max(0, min[i]! - v, v - max[i]!)))
}

export function segmentBoxDistance(a: Vec3, b: Vec3, min: Vec3, max: Vec3, samples = 24): number {
  return rustSegmentBoxDistance(a, b, min, max, samples)
}
