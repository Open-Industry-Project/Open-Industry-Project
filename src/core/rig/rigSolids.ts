// The collision boxes a rig's links are built as. The sim builds its link bodies by the same steps
// (sim/rigBuild.ts buildRigBodies), and sim/rigSolids.test.ts builds every shipped part and compares the two body
// by body, so a reader in core (check-part's measure) sees the bodies a run has.

import { guardColliderCrossSection } from '../geometry/collisionShapes'
import { rigGuardSide } from '../guards/guardOpenings'
import type { RigGeometry } from '../parts/partPackage'
import { rigLinkEmitsBody } from './rigLinkBody'
import { arrayInstanceDeltas, linkHalfExtents, qApply, rigWorldPoses, type Quat, type RigParams, type Vec3 } from './rigPose'

/** one collision box of a rig, in the part's own frame */
export interface RigSolid {
  link: string
  /** half extents along the box's own axes, m */
  he: Vec3
  pos: Vec3
  quat: Quat
  /** which copy of an arrayed link this is */
  instance?: number
  /** a copy of a posable array: it stands where the behavior puts it, and this is its rest place */
  posable?: boolean
}

/**
 * The link bodies of a rig standing at the origin with `joints` set (none: every joint at 0, as a run builds it).
 * `params` size the links and `resolved` are the same params with the package's defaults folded in, which decide
 * the links a `showParam` switches off.
 *
 * Left out, because they are not link bodies: a `conveys` deck (a conveyor body of its own), and what a scene does
 * to a side guard (an opening a neighbour cuts, a run merged across a seam).
 */
export function rigSolids(geo: RigGeometry, params: RigParams, resolved: Record<string, unknown>, joints: Record<string, number> = {}): RigSolid[] {
  const poses = rigWorldPoses(geo, joints, undefined, 1, params)
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const out: RigSolid[] = []
  for (const [name, pose] of poses) {
    const link = byName.get(name)
    if (!link || !rigLinkEmitsBody(link, resolved)) continue
    const raw = linkHalfExtents(link, params)
    // a side guard's collider is thickened outward from its inner face, to the thickness every conveyor family uses
    const side = rigGuardSide(link)
    const grown = side ? guardColliderCrossSection(raw[2]) : null
    const he: Vec3 = grown ? [raw[0], raw[1], grown.hz] : raw
    let pos: Vec3 = [pose.pos[0], pose.pos[1], pose.pos[2]]
    if (grown && grown.outwardShift > 0) {
      const d = qApply(pose.quat, [0, 0, (side === 'left' ? -1 : 1) * grown.outwardShift])
      pos = [pos[0] + d[0], pos[1] + d[1], pos[2] + d[2]]
    }
    if (!link.array) {
      out.push({ link: name, he, pos, quat: pose.quat })
      continue
    }
    // a fixed row sits on the pitch grid of the world it stands in: here, a part at the origin
    const deltas = link.array.posable ? arrayInstanceDeltas(link.array, params, undefined, link.showParam) : arrayInstanceDeltas(link.array, params, { worldPos: [0, 0, 0], worldRotY: 0 }, link.showParam)
    deltas.forEach((delta, instance) => {
      const d = qApply(pose.quat, delta)
      out.push({ link: name, he, pos: [pos[0] + d[0], pos[1] + d[1], pos[2] + d[2]], quat: pose.quat, instance, ...(link.array!.posable ? { posable: true } : {}) })
    })
  }
  return out
}
