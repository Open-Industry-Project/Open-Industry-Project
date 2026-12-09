import { quatFromYXZ } from '../math'
import { qFromAxisAngle } from './rigPose'
import type { Quat } from './rigPose'

/**
 * A placed part's orientation in the world: its yaw, then its pitch and roll (rotationX, rotationZ, YXZ order, as the
 * view draws it). The run builds a rig's beams, zones, bodies and decks from this, so a tilted part senses and
 * collides where it is drawn. A level part keeps the plain yaw quaternion, so its numbers do not move.
 */
export function partRootQuat(part: { rotationY: number; rotationX?: number; rotationZ?: number }): Quat {
  const rx = part.rotationX ?? 0
  const rz = part.rotationZ ?? 0
  return rx === 0 && rz === 0 ? qFromAxisAngle([0, 1, 0], part.rotationY) : quatFromYXZ(rx, part.rotationY, rz)
}

/** whether a placed part is pitched or rolled */
export function partTilted(part: { rotationX?: number; rotationZ?: number }): boolean {
  return (part.rotationX ?? 0) !== 0 || (part.rotationZ ?? 0) !== 0
}
