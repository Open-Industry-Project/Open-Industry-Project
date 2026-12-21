import type { PartInstance } from '../../core/types'
import { buildBeltPath, sampleBeltPath } from '../../core/conveyor/beltPath'
import type { BeltPath } from '../../core/conveyor/beltPath'
import { conveyorSpeedOf } from '../../core/conveyor/conveyorDirection'
import { registryRevision } from '../../core/parts/partRegistry'
import { flexStations } from '../../core/conveyor/flexPath'
import { bedOf } from '../../core/conveyor/conveyorBeds'
import { sweepLength, sweepPoseAt } from '../../core/conveyor/sweepPath'
import { flexPathOf, resolveInclineRad } from '../../core/parts/partGeometry'
import { rustFlowArcPoints, rustFlowFlexPoints } from './sceneMeshKernel'

import type { Vec3 } from '../../core/rig/rigPose'

export const SHAFT_RADIUS = 0.05
export const HEAD_RADIUS = 0.15
export const HEAD_HEIGHT = 0.25
/** how far above the conveying surface the arrow floats (along the surface normal) */
const ARROW_LIFT = 0.3
/** straight-arrow shaft length as a fraction of the bed length (0.6 × the conveyor length) */
const STRAIGHT_FRACTION = 0.6
/** sample spacing along curved/belt paths, m */
const SAMPLE_STEP = 0.3

function beltArrowPoints(path: BeltPath): Vec3[] | null {
  const total = path.topLength
  if (total < 0.3) return null
  const s0 = total * 0.2
  const s1 = total * 0.8
  const n = Math.max(2, Math.ceil((s1 - s0) / SAMPLE_STEP))
  const pts: Vec3[] = []
  for (let i = 0; i <= n; i++) {
    const pose = sampleBeltPath(path, s0 + ((s1 - s0) * i) / n)
    // lift along the in-plane surface normal so the arrow floats over inclines too
    const nx = -Math.sin(pose.angle)
    const ny = Math.cos(pose.angle)
    pts.push([pose.x + nx * ARROW_LIFT, pose.y + ny * ARROW_LIFT, 0])
  }
  return pts
}

/**
 * A flex conveyor's arrow (the `flexPath` handle): along the hinges its sections are fitted through (core flexStations,
 * what the bed is drawn on), over the middle 60% of the bed like a belt's, so it follows every bend the bed is pulled
 * into. The origin is the infeed at roller-top height, so the lift is straight up.
 */
function flexArrowPoints(part: PartInstance): Vec3[] | null {
  const g = flexPathOf(part)
  if (!g || g.points.length === 0) return null
  return rustFlowFlexPoints(flexStations(g.points, g.sections).stations, ARROW_LIFT, SAMPLE_STEP)
}

/**
 * A centred straight span (deck centre at the local origin) along local X - SDK straight/turntable arrows.
 * `inclineRad` is the whole-bed tilt (resolveInclineRad): the bed pivots about its centre by Rz(θ), so the
 * span runs along (cos, sin) and lifts along the tilted normal (−sin, cos), like the belt path's arrow.
 */
function straightArrowPoints(fullLength: number, inclineRad = 0): Vec3[] {
  const half = (fullLength * STRAIGHT_FRACTION) / 2
  const c = Math.cos(inclineRad)
  const s = Math.sin(inclineRad)
  const at = (x: number): Vec3 => [x * c - ARROW_LIFT * s, x * s + ARROW_LIFT * c, 0]
  return [at(-half), at(half)]
}

/**
 * Shaft points for a conveyor part, by its bed kind (core/conveyor/conveyorBeds.ts). Null for a part that doesn't convey.
 * The switch covers every kind, so a new kind fails to compile here until it has an arrow.
 */
function customArrowPoints(part: PartInstance): Vec3[] | null {
  // flex conveyor (`flexPath` handle, no declared bed): along its fitted hinges, whatever shape it is pulled into
  if (flexPathOf(part)) return flexArrowPoints(part)
  const bed = bedOf(part)
  if (!bed) return null
  switch (bed.kind) {
    // belt: sample its resolved segment chain
    case 'path':
      return beltArrowPoints(buildBeltPath(bed.view.segments, bed.view.height))
    // straight and spur: centre-origin bed, arrow along local X centred on the origin
    case 'straight':
      return straightArrowPoints(bed.view.length, resolveInclineRad(part))
    case 'spur':
      return straightArrowPoints(bed.view.straight.length, resolveInclineRad(part))
    // curve: SDK arc convention P(t) = (rc·cos t, 0, −rc·sin t), entry at t=0
    case 'arc': {
      const curved = bed.view
      return rustFlowArcPoints(curved.innerRadius, curved.width, curved.sweepDeg, ARROW_LIFT)
    }
    // swept deck: along its centreline, so a spiral's arrow spirals with it
    case 'sweep': {
      const v = bed.view
      const total = sweepLength(v.frames)
      if (total < 0.05) return null
      const span = total * 0.8
      const n = Math.min(120, Math.max(2, Math.ceil(span / 0.2)))
      const pts: Vec3[] = []
      for (let i = 0; i <= n; i++) {
        const p = sweepPoseAt(v.frames, total * 0.1 + (span * i) / n)!
        pts.push([p.x, p.y + ARROW_LIFT, p.z])
      }
      return pts
    }
    // turntable: the deck is home-oriented at rest (its slew is run state, not a param), so the arrow points
    // along local +X across the plate
    case 'turntable':
      return straightArrowPoints(bed.view.radius * 2)
  }
}

/** part-local shaft centreline points (start -> end, before any speed-sign reversal) */
export function arrowPoints(part: PartInstance): Vec3[] | null {
  return part.type === 'part' ? customArrowPoints(part) : null
}

export function flowArrowSignature(part: PartInstance): string {
  // the sync asks this of every part on every scene change, and each answer runs the conveyor recognizers: cached per
  // part object (parts are immutable snapshots) and package registry revision, its only inputs
  const rev = registryRevision()
  const hit = flowSigCache.get(part)
  if (hit && hit.rev === rev) return hit.sig
  const sig = flowArrowSignatureUncached(part)
  flowSigCache.set(part, { rev, sig })
  return sig
}
const flowSigCache = new WeakMap<PartInstance, { rev: number; sig: string }>()

function flowArrowSignatureUncached(part: PartInstance): string {
  if (part.type !== 'part') return ''
  // SDK conveyors: key on the recognizer's live geometry + the folded speed sign (so toggling `reverse`
  // re-keys and the arrow re-derives), mirroring flowArrowInstances' routing.
  const speed = conveyorSpeedOf(part)
  const flex = flexPathOf(part)
  if (flex) return `Cf|${JSON.stringify(flex.points)}|${speed}`
  const bed = bedOf(part)
  if (!bed) return ''
  switch (bed.kind) {
    case 'path':
      return `Cb|${bed.view.segments.map((s) => `${s.length},${s.tiltDeg}`).join(';')}|${bed.view.height}|${speed}`
    case 'straight':
      return `Cs|${bed.view.length}|${resolveInclineRad(part)}|${speed}`
    case 'spur':
      return `Cs|${bed.view.straight.length}|${resolveInclineRad(part)}|${speed}`
    case 'arc':
      return `Cc|${bed.view.innerRadius}|${bed.view.width}|${bed.view.sweepDeg}|${speed}`
    case 'sweep':
      return `Cw|${bed.view.rows.map((r) => `${r.length},${r.radius},${r.rise}`).join(';')}|${bed.view.width}|${speed}`
    case 'turntable':
      return `Ct|${bed.view.radius}|${speed}`
  }
}
