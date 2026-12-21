/**
 * The flex conveyor's shape: a bed of `n` equal sections hinged end to end, laid along a smooth path.
 * Backed by `engine/part-geometry`.
 */
import { rustFlexPolyline, rustFlexStations } from '../geometry/partGeometryKernel'

export interface FlexStations {
  /** the n+1 hinge points, part-local [x, z], from the infeed (0, 0) to the discharge end */
  stations: [number, number][]
  /** each section's heading, radians, positive toward -Z (the SDK yaw convention) */
  headings: number[]
  /** the turn at the start of each section, radians, at most half a turn either way */
  turns: number[]
  /** the equal chord every section spans: the bed length is n x this */
  pitch: number
  /** the sharpest hinge the fit needs, radians (magnitude) */
  maxHinge: number
}

/** the path as a dense polyline: origin, then a Catmull-Rom curve through the control points */
export function flexPolyline(points: readonly (readonly number[])[]): [number, number][] {
  return rustFlexPolyline(points)
}

/** fit `n` equal-chord sections along the path through `points` */
export function flexStations(points: readonly (readonly number[])[], n: number): FlexStations {
  return rustFlexStations(points, n)
}
