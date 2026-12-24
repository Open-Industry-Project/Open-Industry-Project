import { portableMath } from '../core/motionTrig'
import { PARCEL_TRIANGLES, PARCEL_VERTICES, parcelRestPositions } from '../core/parcelMesh'
import type { Body, RigidWorld } from './rigidWorld'

export function parcelRadius(half: readonly [number, number, number]) {
  return .003 * portableMath.cbrt((half[0] * half[1] * half[2]) / (.3 * .15 * .2))
}

export function createSoftParcel(
  bodies: RigidWorld,
  half: readonly [number, number, number],
  mass: number,
  position: readonly [number, number, number],
  rotation: readonly [number, number, number, number],
  friction: number,
  layer: number,
  velocity: readonly [number, number, number] = [0, 0, 0],
  spin: readonly [number, number, number] = [0, 0, 0],
  /** Set for a polybag: how full its film is. */
  bagFill?: number,
): Body {
  if (!(mass > 0 && Number.isFinite(mass)) || half.some(v => !(v > 0 && Number.isFinite(v)))) {
    throw Error('A soft parcel requires positive dimensions and mass')
  }
  if (bagFill !== undefined) {
    return bodies.addBag({ half, fill: bagFill, mass, position, rotation, velocity, spin, friction, layer, radius: parcelRadius(half) })
  }
  return bodies.addParcel({
    vertices: parcelRestPositions(half), triangles: PARCEL_TRIANGLES,
    mass, position, rotation, velocity, spin, friction, layer, radius: parcelRadius(half),
  })
}

export function readSoftParcel(body: Body, positions = new Float32Array(PARCEL_VERTICES * 3)): Float32Array {
  return body.system.readMesh(body.id, positions)
}
