import {
  BELT_DEFAULT_SEGMENT_LENGTH,
  type BeltGuardOpeningSpec,
  type BeltSegmentSpec,
  type BeltShapePreset,
} from '../types'
import {
  rustBeltColliders,
  rustBeltGuardChords,
  rustBeltSegmentAngles,
  rustBeltSegmentFrames,
  rustBeltXToS,
  rustBuildBeltPath,
  rustMergeCollinearChords,
  rustSampleBeltPath,
} from '../geometry/partGeometryKernel'

/** minimal belt-path inputs (segments + height) - the geometry fields the path builder needs, so any caller
 *  (an SDK belt view, a raw segment list) can build a path. */
export interface BeltPathParams {
  segments: BeltSegmentSpec[]
  height: number
}

/**
 * Path geometry for a multi-segment belt conveyor, backed by `engine/part-geometry`.
 *
 * The path lives in the part's local X-Y plane: +X is segment 0's tangent, +Z is
 * cross-belt (constant), and tilt rotates around +Z. Tail-origin: segment 0 starts at local (0, 0).
 */
export interface BeltRun {
  /** run start point, part-local (x horizontal-ish, y height) */
  x: number
  y: number
  /** tangent angle (rad); 0 = +X, positive inclines up */
  angle: number
  /** straight length after fillet insets at both ends (>= 0: each inset is capped at half the segment) */
  effLength: number
  /** cumulative top-surface arc length at the run start */
  sStart: number
}

/** tangent-fillet arc joining runs[i] and runs[i+1] */
export interface BeltJoint {
  /** arc centre, part-local */
  cx: number
  cy: number
  /** tangent point where the incoming run leaves (arc start), part-local */
  tpx: number
  tpy: number
  /** signed turn angle (rad), incoming tangent -> outgoing tangent */
  turning: number
  /** the belt height, or less where a short segment capped the inset */
  radius: number
  inset: number
  arcLength: number
  sStart: number
  /** incoming tangent angle (rad) */
  angleIn: number
}

export interface BeltBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export interface BeltPath {
  segments: BeltSegmentSpec[]
  /** belt height (the widest fillet bend radius; a joint's own is `radius`); end-drum radius = height / 2 */
  height: number
  runs: BeltRun[]
  /** joints[i] joins runs[i] and runs[i+1]; length = runs.length - 1 */
  joints: BeltJoint[]
  /** total top-surface arc length */
  topLength: number
  /** top + bottom + the two half-pulley wraps */
  loopLength: number
  /** part-local AABB of the top surface (X-Y), tail at y = 0 */
  bounds: BeltBounds
}

/** {x, y} point + tangent angle at an arc-length sample */
export interface BeltPose {
  x: number
  y: number
  angle: number
}

export function beltSegmentAngles(segments: readonly BeltSegmentSpec[]): { angles: number[]; turns: number[] } {
  return rustBeltSegmentAngles(segments)
}

export function beltSegmentFrames(segments: readonly BeltSegmentSpec[]): {
  corners: { x: number; y: number }[]
  tangents: { x: number; y: number }[]
} {
  return rustBeltSegmentFrames(segments)
}

/** horizontal (local X) span of the belt run, used for footprint half-extent + resize */
export function beltHorizontalExtent(segments: readonly BeltSegmentSpec[]): number {
  const { corners } = rustBeltSegmentFrames(segments)
  let lo = Infinity
  let hi = -Infinity
  for (const p of corners) {
    if (p.x < lo) lo = p.x
    if (p.x > hi) hi = p.x
  }
  return Math.max(hi - lo, 0)
}

/** Build the tail-origin path for a set of segments + belt height. */
export function buildBeltPath(segments: readonly BeltSegmentSpec[], height: number): BeltPath {
  const built = rustBuildBeltPath(segments, height)
  return {
    segments: segments.map((sp) => ({ ...sp })),
    ...built,
  }
}

/** Build the path straight from belt params (segments + height). */
export function beltPathFromParams(p: BeltPathParams): BeltPath {
  const segs = p.segments.length > 0 ? p.segments : defaultBeltSegments()
  return buildBeltPath(segs, p.height)
}

/** Sample the top surface at arc-length `sIn`, returning point + tangent angle. */
export function sampleBeltPath(path: BeltPath, sIn: number): BeltPose {
  return rustSampleBeltPath(path, sIn, false)
}

export function beltStartPose(path: BeltPath): BeltPose {
  return sampleBeltPath(path, 0)
}

export function beltEndPose(path: BeltPath): BeltPose {
  return sampleBeltPath(path, path.topLength)
}

/** Map a part-local X to top-surface arc-length s. */
export function beltXToS(path: BeltPath, xLocal: number): number {
  return rustBeltXToS(path, xLocal, false)
}

/** beltXToS, extrapolating past the ends along the end tangents. */
export function beltXToSExt(path: BeltPath, xLocal: number): number {
  return rustBeltXToS(path, xLocal, true)
}

// --- collision descriptors ----

export interface BeltBoxDescriptor {
  /** straight run box: local centre (x,y), tilt angle (rad), full size (len,height,width) */
  kind: 'box'
  cx: number
  cy: number
  angle: number
  length: number
  height: number
  /** signed surface velocity unit tangent (x,y) at this body */
  tanX: number
  tanY: number
}

export interface BeltHullDescriptor {
  /** bend prism: convex hull points in part-local X-Y (z added at ±width/2 by the consumer) */
  kind: 'hull'
  points: { x: number; y: number }[]
  /** surface velocity unit tangent (x,y) at the prism mid */
  tanX: number
  tanY: number
}

export type BeltCollider = BeltBoxDescriptor | BeltHullDescriptor

export function beltColliders(path: BeltPath, minLength: number): BeltCollider[] {
  return rustBeltColliders(path, minLength)
}

// --- side-guard chords (shared by renderer + physics) ----------------------

export interface BeltGuardChord {
  /** chord midpoint on the surface centreline, part-local X-Y */
  midX: number
  midY: number
  /** chord length, m */
  len: number
  /** chord angle (rad) about local Z */
  angle: number
}

type SRange = [number, number]

export interface BeltChordOpts {
  /**
   * extend the first/last chord straight off the end tangents by the pulley radius
   * so frame/guards cover the end-drum region (back/front extensions)
   */
  extendEnds?: boolean
  /** sub-chords per bend so frame/guards follow the arc instead of cutting across */
  bendSubdiv?: number
  /** more openings, already in top-surface arc length (the authored ones, manualGuardOpenings) */
  openingsS?: readonly SRange[]
}

/** sample the surface, extrapolating straight along the end tangents past the ends */
export function sampleBeltPathExt(path: BeltPath, s: number): BeltPose {
  return rustSampleBeltPath(path, s, true)
}

export function beltGuardChords(
  path: BeltPath,
  openingsX: readonly SRange[],
  opts: BeltChordOpts = {},
): BeltGuardChord[] {
  return rustBeltGuardChords(path, openingsX, opts.openingsS ?? [], !!opts.extendEnds, Math.max(1, opts.bendSubdiv ?? 1))
}

export function mergeCollinearChords(chords: readonly BeltGuardChord[]): BeltGuardChord[] {
  return rustMergeCollinearChords(chords)
}

export function manualGuardOpenings(specs: readonly BeltGuardOpeningSpec[]): { left: SRange[]; right: SRange[] } {
  const left: SRange[] = []
  const right: SRange[] = []
  for (const o of specs) {
    if (o.arcEnd <= o.arcStart) continue
    const r: SRange = [o.arcStart, o.arcEnd]
    if (o.side === 'left' || o.side === 'both') left.push(r)
    if (o.side === 'right' || o.side === 'both') right.push(r)
  }
  return { left, right }
}

// --- shape presets (segment templates) -------------------------

const PRESET_INCLINE_DEG = 12
const PRESET_WALK_THRU_DEG = 25
const PRESET_NOSE_OVER_DEG = 8
const PRESET_FLAT_LEN = 2
const PRESET_RAMP_LEN = 3

const PRESET_TEMPLATES: Record<Exclude<BeltShapePreset, 'custom'>, BeltSegmentSpec[]> = {
  straight: [{ length: BELT_DEFAULT_SEGMENT_LENGTH, tiltDeg: 0 }],
  zframe: [
    { length: PRESET_FLAT_LEN, tiltDeg: 0 },
    { length: PRESET_RAMP_LEN, tiltDeg: PRESET_INCLINE_DEG },
    { length: PRESET_FLAT_LEN, tiltDeg: -PRESET_INCLINE_DEG },
  ],
  walkthru: [
    { length: PRESET_FLAT_LEN, tiltDeg: 0 },
    { length: PRESET_RAMP_LEN, tiltDeg: PRESET_WALK_THRU_DEG },
    { length: PRESET_FLAT_LEN, tiltDeg: -PRESET_WALK_THRU_DEG },
    { length: PRESET_RAMP_LEN, tiltDeg: -PRESET_WALK_THRU_DEG },
    { length: PRESET_FLAT_LEN, tiltDeg: PRESET_WALK_THRU_DEG },
  ],
  noseover: [
    { length: PRESET_FLAT_LEN, tiltDeg: 0 },
    { length: PRESET_RAMP_LEN, tiltDeg: -PRESET_NOSE_OVER_DEG },
  ],
}

export function defaultBeltSegments(): BeltSegmentSpec[] {
  return PRESET_TEMPLATES.straight.map((s) => ({ ...s }))
}

export function beltPresetSegments(preset: BeltShapePreset): BeltSegmentSpec[] | null {
  if (preset === 'custom') return null
  return PRESET_TEMPLATES[preset].map((s) => ({ ...s }))
}

/** segments equal a preset template (so a freshly-stamped belt keeps its preset label) */
export function beltMatchesPreset(segments: readonly BeltSegmentSpec[], preset: BeltShapePreset): boolean {
  if (preset === 'custom') return true
  const tpl = PRESET_TEMPLATES[preset]
  if (tpl.length !== segments.length) return false
  return tpl.every(
    (t, i) =>
      Math.abs(t.length - segments[i]!.length) < 1e-6 && Math.abs(t.tiltDeg - segments[i]!.tiltDeg) < 1e-6,
  )
}
