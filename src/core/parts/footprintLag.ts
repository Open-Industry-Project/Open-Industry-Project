// A check of a rig part for check-part: a param that resizes the rig's links while the part's footprint stays as it
// was. The footprint is what placement, selection, snapping and the layout checks read as where the part is, so a
// despawner whose footprint stays 2 m across when its volume is set to 0.2 m is seen standing where it does not.
// The cause is `bounds` written as fixed numbers. A `bounds.params` entry ties a field to the param.
//
// A part with a conveyor bed, and a flex conveyor, are left out: their footprint is read from the bed or the path.

import type { PartPackage } from './partPackage'
import { flexPathOf, isConveyorLike, partFootprint } from './partGeometry'
import { showParamShows } from '../rig/rigLinkBody'
import { linkHalfExtents, qApply, rigWorldPoses, type RigParams } from '../rig/rigPose'
import { createSdkPart } from '../scene/scene'
import type { PartInstance } from '../types'

export interface FootprintLag {
  /** the param that was changed */
  param: string
  /** its default, and the value it was changed to */
  from: number
  to: number
  /** the side of the part's box that moved: `x0` is the -X side, `y1` the top */
  side: 'x0' | 'x1' | 'y0' | 'y1' | 'z0' | 'z1'
  /** how far the links moved that side (m), and how far the footprint moved it */
  links: number
  footprint: number
}

const SIDES = ['x0', 'x1', 'y0', 'y1', 'z0', 'z1'] as const
/** a side that moves less than this is not reported (m) */
const MOVED = 0.05

/** the box the rig's box and cylinder links fill at rest, as [x0, x1, y0, y1, z0, z1]; links core cannot measure
 *  (a mesh, a label, a leg, an array) are left out */
function linkBox(pkg: PartPackage, params: RigParams): number[] | null {
  const geo = pkg.geometry
  if (geo.kind !== 'rig') return null
  const poses = rigWorldPoses(geo, {}, undefined, 1, params)
  const box = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity]
  for (const link of geo.links) {
    const pose = poses.get(link.name)
    if ((link.shape.kind !== 'box' && link.shape.kind !== 'cylinder') || link.array || !pose || !showParamShows(link.showParam, params)) continue
    const h = linkHalfExtents(link, params)
    for (let i = 0; i < 8; i++) {
      const c = qApply(pose.quat, [i & 1 ? h[0] : -h[0], i & 2 ? h[1] : -h[1], i & 4 ? h[2] : -h[2]])
      for (let a = 0; a < 3; a++) {
        box[a * 2] = Math.min(box[a * 2]!, c[a]! + pose.pos[a]!)
        box[a * 2 + 1] = Math.max(box[a * 2 + 1]!, c[a]! + pose.pos[a]!)
      }
    }
  }
  return box[0] === Infinity ? null : box
}

function footprintBox(part: PartInstance): number[] {
  const f = partFootprint(part)
  return [(f.cx ?? 0) - f.hx, (f.cx ?? 0) + f.hx, f.y0, f.y1, (f.cz ?? 0) - f.hz, (f.cz ?? 0) + f.hz]
}

/**
 * The params of a rig part that move a side of its links' box outward by more than 5 cm while the footprint moves that side
 * by less than half as far. Each numeric param is tried at one other value: twice its default inside its range, or
 * half when it is already at its maximum. The package must be registered.
 */
export function footprintLag(pkg: PartPackage): FootprintLag[] {
  if (pkg.geometry.kind !== 'rig') return []
  const base = createSdkPart(pkg, 'footprint-lag-probe', [0, 0, 0])
  if (isConveyorLike(base) || flexPathOf(base)) return []
  const links0 = linkBox(pkg, base.params as RigParams)
  if (!links0) return []
  const foot0 = footprintBox(base)
  const out: FootprintLag[] = []
  for (const [param, spec] of Object.entries(pkg.params)) {
    if (spec.type !== 'number' || typeof spec.default !== 'number') continue
    const from = spec.default
    const clamp = (v: number): number => Math.min(spec.max ?? Infinity, Math.max(spec.min ?? -Infinity, v))
    let to = clamp(from === 0 ? (spec.max ?? 1) : from * 2)
    if (to === from) to = clamp(from / 2)
    if (to === from) continue
    const part = { ...base, params: { ...base.params, [param]: to } } as PartInstance
    const links1 = linkBox(pkg, part.params as RigParams)
    if (!links1) continue
    const foot1 = footprintBox(part)
    for (let i = 0; i < 6; i++) {
      const links = links1[i]! - links0[i]!
      const footprint = foot1[i]! - foot0[i]!
      // a side that moves inward is not reported: a link core cannot measure (a mesh leg) may still stand there
      const outward = i % 2 === 0 ? -links : links
      if (outward > MOVED && Math.abs(footprint - links) > outward / 2) out.push({ param, from, to, side: SIDES[i]!, links, footprint })
    }
  }
  return out
}
