// A part's detection zones (rig links with a `zone`) as boxes in the world, and the test of whether a cargo body is
// in one. The sim (sim/cargoSensing.ts) and the stopped scene's counts (zoneCounts.ts) both read these, so a zone
// holds the same cargo before Run as after it.

import { boxesOverlap } from './boxOverlap'
import type { PartPackage } from './parts/partPackage'
import { partRootQuat, partTilted } from './rig/partRoot'
import { qApply, qConjugate, qMul, resolvedBoxSize, rigWorldPoses } from './rig/rigPose'
import type { Quat, RigParams } from './rig/rigPose'
import type { SdkPart } from './types'

/** A zone's box in the world. It is axis-aligned in the part's yaw frame (`cos` / `sin` of the yaw) unless it
 *  carries `inv`, the turn from the world into the box's frame: a pitched or rolled part's zone does, a zone on a
 *  link that is itself turned does, and every zone that counts by overlap does. */
export interface ZoneBox {
  name: string
  cx: number
  cy: number
  cz: number
  hx: number
  hy: number
  hz: number
  cos: number
  sin: number
  inv?: Quat
  /** the zone holds a body while any of the body is inside (`counts: 'overlap'`), not only while its centre is */
  overlap?: true
}

const turned = (q: Quat): boolean => Math.abs(q[0]) > 1e-9 || Math.abs(q[1]) > 1e-9 || Math.abs(q[2]) > 1e-9

/** The zone box of each `zone` link of a rig part, at the rig's rest pose and the part's params. */
export function zoneBoxes(part: SdkPart, geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, scale: number): ZoneBox[] {
  const zoned = geo.links.filter((l) => l.zone)
  if (zoned.length === 0) return []
  const partQuat = partRootQuat(part)
  const tilted = partTilted(part)
  const rest = rigWorldPoses(geo, {}, undefined, scale, part.params as RigParams)
  const cos = Math.cos(part.rotationY)
  const sin = Math.sin(part.rotationY)
  const zones: ZoneBox[] = []
  for (const link of zoned) {
    const lp = rest.get(link.name)
    if (!lp || !link.zone) continue
    const wp = qApply(partQuat, lp.pos)
    // the box follows the instance's params, so a resizable despawner's zone tracks its sliders
    const s = resolvedBoxSize(link.zone.size, link.zone.sizeParams, part.params as RigParams)
    const overlap = link.zone.counts === 'overlap'
    const linkTurned = turned(lp.quat)
    const inv = tilted || linkTurned || overlap ? qConjugate(linkTurned ? qMul(partQuat, lp.quat) : partQuat) : undefined
    zones.push({ name: link.name, cx: part.position[0] + wp[0], cy: part.position[1] + wp[1], cz: part.position[2] + wp[2], hx: s[0] / 2, hy: s[1] / 2, hz: s[2] / 2, cos, sin, ...(inv ? { inv } : {}), ...(overlap ? { overlap } : {}) })
  }
  return zones
}

/** Is a world point inside a zone box? */
export function pointInZone(z: ZoneBox, x: number, y: number, zc: number): boolean {
  if (z.inv) {
    const l = qApply(z.inv, [x - z.cx, y - z.cy, zc - z.cz])
    return Math.abs(l[0]) <= z.hx && Math.abs(l[1]) <= z.hy && Math.abs(l[2]) <= z.hz
  }
  if (y < z.cy - z.hy || y > z.cy + z.hy) return false
  const dx = x - z.cx
  const dz = zc - z.cz
  const lx = dx * z.cos - dz * z.sin
  const lz = dx * z.sin + dz * z.cos
  return Math.abs(lx) <= z.hx && Math.abs(lz) <= z.hz
}

/** Does a zone hold a body? Its centre is inside, or for a zone that counts by overlap, any of its box is. The body
 *  is given as its world centre, its orientation and its half extents. */
export function bodyInZone(z: ZoneBox, x: number, y: number, zc: number, qx: number, qy: number, qz: number, qw: number, hx: number, hy: number, hz: number): boolean {
  if (!z.overlap || !z.inv) return pointInZone(z, x, y, zc)
  const c = qApply(z.inv, [x - z.cx, y - z.cy, zc - z.cz])
  return boxesOverlap([z.hx, z.hy, z.hz], c, qMul(z.inv, [qx, qy, qz, qw]), [hx, hy, hz])
}
