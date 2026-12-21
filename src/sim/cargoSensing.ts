// Cargo beams and grippers share pose rows aligned with CargoRegistry.boxes.
import type { Body } from './rigidWorld'
import { geometry } from '../core/cargoGeometry'
import { rayCapsuleY, writePieces } from '../core/beamCast'
import type { FrameBeamHit } from '../core/frame'
import type { ParamValue } from '../core/parts/partApi'
import type { PartPackage } from '../core/parts/partPackage'
import { copyGripName } from '../core/parts/partPackage'
import { beamCopyOffsets, qApply, resolvedBeamRange, rigWorldPoses } from '../core/rig/rigPose'
import { partRootQuat } from '../core/rig/partRoot'
import type { RigParams, Vec3 } from '../core/rig/rigPose'
import type { SdkPart } from '../core/types'
import { marksOf } from './worldTypes'
import type { LiveBox } from './worldTypes'
import type { ParcelBeams } from './parcelBeams'

/** a sensor part's world-space beam ray, with the link-local `axis` it is re-aimed from when its link moves */
export interface BeamEmitter {
  name: string
  origin: Vec3
  dir: Vec3
  range: number
  axis: Vec3
  /** for one ray of a row of beams (a beam link with an `array`): the link it rides, and where it leaves from in
   *  that link's frame. `name` is then `link#index`, and the part also reads the row as one beam under `link`. */
  link?: string
  offset?: Vec3
}

/** The world box a part's beams lie in, and what it was measured from: an emitter is re-aimed by replacing its
 *  origin and direction (RigDriver.drive), so the same objects and ranges mean the same box. */
export interface BeamBounds {
  x0: number
  y0: number
  z0: number
  x1: number
  y1: number
  z1: number
  origins: Vec3[]
  dirs: Vec3[]
  ranges: number[]
}

// The pilot's kinematic capsule pushes cargo. The renderer checks the
// walk against the scene. Cargo does not push the pilot back.
export const PILOT_BODY_RADIUS = 0.3
export const PILOT_BODY_HEIGHT = 1.8
/** the tint a sensor beam reads off the pilot's body: a mid grey, which a colour sensor calls "no colour" rather
 *  than mistaking a person for a red box */
export const PILOT_BEAM_COLOR: [number, number, number] = [0.35, 0.35, 0.35]

// The zones themselves are core's (core/zoneBox.ts), shared with the stopped scene's counts.
export { bodyInZone, pointInZone, zoneBoxes as rigZones } from '../core/zoneBox'
export type { ZoneBox } from '../core/zoneBox'

// C-sensing: the world-space ray (origin + unit dir) for each beam link of a sensor rig, at its rest pose. A static
// sensor keeps it for the part's lifetime; a beam on a moving link is re-aimed by RigDriver.drive.
export function rigBeams(part: SdkPart, geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, scale: number, resolvedParams: Record<string, ParamValue>): BeamEmitter[] {
  const emitters = geo.links.filter((l) => l.beam)
  if (emitters.length === 0) return []
  const partQuat = partRootQuat(part)
  const rest = rigWorldPoses(geo, {}, undefined, scale, part.params as RigParams)
  const beams: BeamEmitter[] = []
  for (const link of emitters) {
    const lp = rest.get(link.name)
    if (!lp || !link.beam) continue
    const wp = qApply(partQuat, lp.pos)
    const origin: Vec3 = [part.position[0] + wp[0], part.position[1] + wp[1], part.position[2] + wp[2]]
    const axis: Vec3 = [...(link.beam.axis ?? [0, 0, 1])]
    const ld = qApply(lp.quat, axis) // link-local beam axis → part frame
    const wd = qApply(partQuat, ld) // → world
    const len = Math.hypot(wd[0], wd[1], wd[2]) || 1
    // `rangeParam` (default-resolved) sets the sensing reach; else the static range (rigPose.resolvedBeamRange)
    const range = resolvedBeamRange(link.beam, resolvedParams)
    const dir: Vec3 = [wd[0] / len, wd[1] / len, wd[2] / len]
    const row = beamCopyOffsets(link, resolvedParams as RigParams)
    if (row === null) {
      beams.push({ name: link.name, origin, dir, range, axis })
      continue
    }
    row.forEach((offset, i) => {
      const d = qApply(partQuat, qApply(lp.quat, [offset[0] * scale, offset[1] * scale, offset[2] * scale]))
      beams.push({ name: copyGripName(link.name, i), origin: [origin[0] + d[0], origin[1] + d[1], origin[2] + d[2]], dir: [dir[0], dir[1], dir[2]], range, axis, link: link.name, offset })
    })
  }
  return beams
}

function sameColor(a: readonly number[], b: readonly number[]): boolean {
  return a === b || (a[0] === b[0] && a[1] === b[1] && a[2] === b[2])
}

// Cast one world beam against every cargo box; return the nearest hit (or a clear result at full range).
// `snap` is the step's batched pose rows, `near` the rows the cargo registry's floor grid says may lie
// near the beam (null = every row), `pilotBody` the walking pilot.
// `hit.box` is left holding the cargo body the beam hit, or null when it is clear or hit the pilot (ctx.markHit).
// `prev` is what this beam read on the step before. The same object is returned when the beam reads the same now,
// so a beam with nothing new allocates nothing and its caller can tell by comparing the two. A reading is never
// written in place.
export function castBeamRows(
  origin: Vec3,
  dir: Vec3,
  range: number,
  boxes: readonly LiveBox[],
  snap: Float32Array,
  near: readonly number[] | null,
  pilotBody: Body | null,
  hit?: { box: LiveBox | null },
  prev?: FrameBeamHit,
  parcels?: ParcelBeams,
): FrameBeamHit {
  const rows = near?.length ?? boxes.length
  let size = 6
  for (let k = 0; k < rows; k++) {
    const box = boxes[near ? near[k]! : k]!
    if (!box.soft) size += 12 + (box.pieces?.length ?? 0) * 10
  }
  const d = geometry.data(size)
  d.set(origin)
  d.set(dir, 3)
  let at = 6
  for (let k = 0; k < rows; k++) {
    const i = near ? near[k]! : k
    const box = boxes[i]!
    if (box.soft) continue
    at = writeCargoRow(d, at, snap, i, box)
    d[at++] = box.pieces?.length ?? 0
    if (box.pieces) at = writePieces(d, at, box.pieces)
  }
  let best = geometry.wasm.cast(range)
  let bestT = d[0]!
  if (parcels) {
    best = parcels.cast(origin, dir, range, best, bestT)
    bestT = parcels.distance
  }
  return finishBeam(origin, dir, range, best < 0 ? null : boxes[best]!, bestT, pilotBody, hit, prev)
}

/** The pilot is outside the cargo grid. Only a nearer capsule obscures a cargo hit. */
export function finishBeam(origin: Vec3, dir: Vec3, range: number, best: LiveBox | null, bestT: number,
  pilotBody: Body | null, hit?: { box: LiveBox | null }, prev?: FrameBeamHit): FrameBeamHit {
  if (hit) hit.box = null
  // the walking pilot blocks beams like a person blocks a real photo-eye (and a light curtain exists to see
  // one). Beams only: zones count and despawn cargo, so the pilot never enters a sink's tally. That includes a
  // light curtain's muting sensors: a person who blocks them in the right order mutes it, as on a real line.
  if (pilotBody) {
    const p = pilotBody.position
    const t = rayCapsuleY(origin, dir, p[0], p[1], p[2], (PILOT_BODY_HEIGHT - 2 * PILOT_BODY_RADIUS) / 2, PILOT_BODY_RADIUS)
    if (t !== null && t <= range && t < bestT) {
      if (prev && prev.hit && prev.distance === t && prev.marks === undefined && sameColor(prev.color, PILOT_BEAM_COLOR)) return prev
      return { hit: true, distance: t, color: PILOT_BEAM_COLOR }
    }
  }
  return beamReading(best, bestT, range, hit, prev)
}

/** Marks can change even while the same cargo sits across the ray. */
export function sameCargoReading(prev: FrameBeamHit, box: LiveBox, distance: number, marks = marksOf(box)): boolean {
  return prev.hit && prev.distance === distance && prev.marks === (marks ?? undefined) && sameColor(prev.color, box.color)
}

export function beamReading(best: LiveBox | null, bestT: number, range: number,
  hit?: { box: LiveBox | null }, prev?: FrameBeamHit): FrameBeamHit {
  if (hit) hit.box = best
  if (!best) {
    if (prev && !prev.hit && prev.distance === range) return prev
    return { hit: false, distance: range, color: [0, 0, 0] }
  }
  const marks = marksOf(best)
  if (prev && sameCargoReading(prev, best, bestT, marks)) return prev
  return { hit: true, distance: bestT, color: best.color, ...(marks ? { marks } : {}) }
}

export function writeCargoRow(d: Float64Array, at: number, snap: Float32Array, i: number, box: LiveBox) {
  for (let j = 0; j < 7; j++) d[at++] = snap[i * 7 + j]!
  d[at++] = box.hx
  d[at++] = box.hy
  d[at++] = box.hz
  d[at++] = i
  return at
}
