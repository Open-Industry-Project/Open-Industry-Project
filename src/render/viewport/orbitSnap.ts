import { rustSnapOrbitAngles } from '../scene/sceneMeshKernel'

/** the angle between snap stops: the straight views and the diagonals between them */
export const ORBIT_SNAP_STEP = Math.PI / 4
/** how close (radians, on each angle) the orbit has to come to a stop before it snaps there: 10° */
export const ORBIT_SNAP_THRESHOLD = (10 * Math.PI) / 180

export interface OrbitSnapStop {
  theta: number
  phi: number
  /** a straight view: top (any side up) or one of the four sides */
  axis: boolean
}

export function snapOrbitAngles(theta: number, phi: number, minPhi: number, maxPhi: number): OrbitSnapStop | null {
  return rustSnapOrbitAngles(theta, phi, minPhi, maxPhi)
}

/** `a` folded into (-PI, PI]: the short way round between two azimuths */
export function wrapAngle(a: number): number {
  return a - 2 * Math.PI * Math.round(a / (2 * Math.PI))
}
