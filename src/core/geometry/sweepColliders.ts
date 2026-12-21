import { CONVEYOR_BODY_THICKNESS, MAX_SEGMENT_DEG } from '../types'
import type { SweepRowFrame } from '../conveyor/sweepPath'
import type { ConveyorEntry, ConveyorSubShape } from './collisionShapes'
import { rustSweepDeckSubs } from './partGeometryKernel'

/** how coarsely to step a curve. The physics deck takes the default; the editor proxy takes a coarser one. */
export interface SweepDeckOptions {
  /** slab thickness below the running surface (m) */
  thickness?: number
  /** longest turn one wedge may span (deg) */
  maxSegmentDeg?: number
}

/**
 * The collision facets of a swept conveying deck (src/core/conveyor/sweepPath.ts), part-local,
 * backed by `engine/part-geometry`.
 *
 * A row's whole length drives from one shared entry object so `ConveyorFacets` binds one slot per row.
 */
export function sweepDeckSubs(
  frames: readonly SweepRowFrame[],
  width: number,
  speed: number,
  worldX: number,
  worldZ: number,
  rotationY: number,
  opts: SweepDeckOptions = {},
): ConveyorSubShape[] {
  if (frames.length === 0 || width <= 0) return []
  const th = opts.thickness ?? CONVEYOR_BODY_THICKNESS
  const maxDeg = opts.maxSegmentDeg ?? MAX_SEGMENT_DEG
  const res = rustSweepDeckSubs(frames, width, speed, worldX, worldZ, rotationY, th, maxDeg)
  const entries: ConveyorEntry[] = res.entries
  return res.wedges.map((w) => ({
    hull: w.points,
    lx: 0,
    ly: 0,
    lz: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    entry: entries[w.row]!,
    flow: w.flow,
    normal: w.normal,
  }))
}
