// The box a rig's links fill at rest, measured in core: what a rig's footprint is read from when it declares no
// bounds, and what moves a declared footprint with the params (partGeometry.ts partFootprint).

import type { RigGeometry } from '../parts/partPackage'
import { corners, fromTRS, plus } from '../geometry/affine'
import { rigSurface } from '../geometry/rigSurface'
import { growBox } from '../glbBox'
import { showParamShows } from './rigLinkBody'
import { arrayInstanceDeltas, linkHalfExtents, qApply, rigWorldPoses, type RigParams, type Vec3 } from './rigPose'

/**
 * The part-local box a rig fills at rest, measured from its links: each box, cylinder, cone and surface at rest with
 * the instance's params, rotated into the part frame. The footprint of a rig that declares no `bounds`
 * (partGeometry.ts partFootprint), so a part made in the app or written without bounds snaps and selects as the shape
 * it is. Null when core can't measure the rig: a mesh, label or leg link (their size is the model's or the host's),
 * an array, or an incline; the caller keeps its default box then. A frame link draws nothing, and a link its
 * `showParam` turns off is left out.
 */
export function rigRestExtent(geo: RigGeometry, params: RigParams): { min: Vec3; max: Vec3 } | null {
  const e = rigMeasuredExtent(geo, params)
  return e && e.whole ? { min: e.min, max: e.max } : null
}

/**
 * The part-local box of the links core can measure, at rest with the instance's params.
 * `whole` is false when the rig also has a link core can't measure (a mesh, a label, a leg, an array), so the box
 * may not cover the part. Null for an inclined rig and for one with nothing to measure.
 */
export function rigMeasuredExtent(geo: RigGeometry, params: RigParams): { min: Vec3; max: Vec3; whole: boolean } | null {
  if (geo.inclineParam !== undefined) return null
  const poses = rigWorldPoses(geo, {}, undefined, 1, params)
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  let whole = true
  for (const link of geo.links) {
    const s = link.shape
    if (s.kind === 'frame') continue
    if (s.kind !== 'surface' && ((s.kind !== 'box' && s.kind !== 'cylinder' && s.kind !== 'cone') || link.array)) {
      whole = false
      continue
    }
    if (!showParamShows(link.showParam, params)) continue
    const pose = poses.get(link.name)
    if (!pose) {
      whole = false
      continue
    }
    if (s.kind === 'surface') {
      try {
        const box = rigSurface(s, params)
        const points = corners(fromTRS(pose.pos, pose.quat), box.min, box.max)
        const deltas = link.array ? arrayInstanceDeltas(link.array, params, undefined, link.showParam) : [[0, 0, 0] as Vec3]
        for (const delta of deltas) {
          const move = qApply(pose.quat, delta)
          for (const point of points) growBox({ min, max }, plus(point, move))
        }
      } catch { whole = false } // The renderer reports invalid placement dimensions.
      continue
    }
    const h = s.kind === 'cone' ? ([s.radius, s.height / 2, s.radius] as Vec3) : linkHalfExtents(link, params)
    // the half extents of a rotated box, on the part's axes: |R| applied to h
    const [x, y, z, w] = pose.quat
    const r = [
      [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
      [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
      [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    for (let i = 0; i < 3; i++) {
      const e = Math.abs(r[i]![0]!) * h[0] + Math.abs(r[i]![1]!) * h[1] + Math.abs(r[i]![2]!) * h[2]
      min[i] = Math.min(min[i]!, pose.pos[i]! - e)
      max[i] = Math.max(max[i]!, pose.pos[i]! + e)
    }
  }
  return min[0] === Infinity ? null : { min, max, whole }
}
