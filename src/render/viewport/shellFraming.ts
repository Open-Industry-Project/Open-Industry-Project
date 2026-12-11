// Framing parts that stand inside a building. focusOn backs the camera off along its direction until the parts fit,
// and a wide frame took it up to the eaves, where the roof does not auto-hide (building.ts hides it only above the
// eave at a steep pitch). The picture was then the underside of the roof and an eave beam. So the camera stays under
// the roof instead, closer than the fit asks for. Walls need no limit: one the camera passes through hides itself
// (wallAutoHide.ts).

import { ROOF_HIDE_PITCH_DEG, buildingEaveHeight } from '../../core/types'
import type { PartInstance } from '../../core/types'

/** a building's footprint and eave, in the scene's frame */
export interface Shell {
  x: number
  y: number
  z: number
  rotationY: number
  /** half the footprint along the building's own X and Z */
  hx: number
  hz: number
  /** eave height above the building's origin */
  eave: number
}

/** the roof trusses hang below the eave, so the camera stops this far under it */
export const CEILING_CLEARANCE = 2

const SECTION = 10
const ROOF_HIDE_SIN = Math.sin((ROOF_HIDE_PITCH_DEG * Math.PI) / 180)

/** The buildings among these parts whose roof is drawn. A building with its roof turned off is no obstacle. */
export function roofedShells(parts: Iterable<PartInstance>): Shell[] {
  const out: Shell[] = []
  for (const p of parts) {
    if (p.type !== 'building' || p.params.roofVisible === false) continue
    out.push({
      x: p.position[0],
      y: p.position[1],
      z: p.position[2],
      rotationY: p.rotationY,
      hx: (p.params.lengthSections * SECTION) / 2,
      hz: (p.params.widthSections * SECTION) / 2,
      eave: buildingEaveHeight(p.params.heightSections),
    })
  }
  return out
}

/**
 * How far from `center` along the unit vector `dir` the camera may stand: `dist`, or less when that would take it
 * above the ceiling of a building `center` is inside. Never less than `minDist`. A camera looking down at
 * ROOF_HIDE_PITCH_DEG or more is not limited, because the roof hides for it once it is above the eave.
 */
export function distanceUnderRoof(
  center: { x: number; y: number; z: number },
  dir: { x: number; y: number; z: number },
  dist: number,
  shells: readonly Shell[],
  minDist: number,
): number {
  if (dir.y <= 0 || dir.y >= ROOF_HIDE_SIN) return dist
  let out = dist
  for (const s of shells) {
    const dx = center.x - s.x
    const dz = center.z - s.z
    const c = Math.cos(s.rotationY)
    const n = Math.sin(s.rotationY)
    // into the building's own frame (the inverse of three's rotation about Y)
    const lx = c * dx - n * dz
    const lz = n * dx + c * dz
    if (Math.abs(lx) > s.hx || Math.abs(lz) > s.hz) continue
    const ceiling = s.y + s.eave - CEILING_CLEARANCE
    if (center.y >= ceiling) continue
    out = Math.min(out, Math.max((ceiling - center.y) / dir.y, minDist))
  }
  return out
}
