// Which of several camera positions sees some parts clearest, and what each still hides of them. focusOn uses it
// to pick the corner a walkthrough step or capture_view frames from, and capture_view reports what it found.

import { Box3, Vector3 } from 'three'
import type { Camera, Object3D, Raycaster } from 'three'
import type { FocusSight } from '../api'

/** how far toward its corners the points tested for sight lie, as a share of the part's half size */
export const SIGHT_SPREAD = 0.6

/** metres before a test point within which another part does not hide it: a guard further off still does */
export const SIGHT_CONTACT = 0.1

/** the most parts tested: each costs nine rays through the scene per camera position */
export const SIGHT_MAX_PARTS = 12

/** what the sight test needs of the view */
export interface SightHost {
  readonly raycaster: Raycaster
  readonly camera: Camera
  readonly partsGroup: Object3D
  raycastParts(): Object3D[]
  /** is this hit object drawn: a hidden mesh does not block */
  drawn(obj: Object3D): boolean
}

/** a part to keep in sight: its id, the centre it is framed on, and its drawn object for the bounds */
export interface SightPart {
  id: string
  center: Vector3
  object: Object3D
}

/** the points of a part a camera should see: its centre, and eight points toward the corners of its bounds */
export function sightPoints(part: SightPart): Vector3[] {
  part.object.updateWorldMatrix(true, true)
  const box = new Box3().setFromObject(part.object)
  if (box.isEmpty()) return [part.center.clone()]
  const half = box.getSize(new Vector3()).multiplyScalar(SIGHT_SPREAD / 2)
  const out = [part.center.clone()]
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) out.push(part.center.clone().add(new Vector3(sx * half.x, sy * half.y, sz * half.z)))
  return out
}

/** Is nothing drawn between `from` and the point `at` on part `id`? The part itself, and what is not drawn, do not block. */
export function inClearSight(host: SightHost, from: Vector3, at: Vector3, id: string): boolean {
  const toward = new Vector3().subVectors(at, from)
  const far = toward.length()
  host.raycaster.set(from, toward.normalize())
  // a fat line's raycast reads the camera, which `set` does not give it (setFromCamera does)
  host.raycaster.camera = host.camera
  for (const hit of host.raycaster.intersectObjects(host.raycastParts(), true)) {
    // what lies this close to the point is what the part is mounted on or against (a sensor's back points sit behind
    // the conveyor frame it is bolted to), not something in front of it
    if (hit.distance >= far - SIGHT_CONTACT) break
    if (!host.drawn(hit.object)) continue
    let node: Object3D | null = hit.object
    while (node && node !== host.partsGroup && typeof node.userData.partId !== 'string') node = node.parent
    const hitId = node?.userData.partId as string | undefined
    if (hitId === undefined) continue
    return hitId === id
  }
  return true
}

/**
 * The camera position, of `from`, that sees `parts` clearest. Several points across each part, not its centre
 * alone: one ray through a gap in a wire fence passes, and the part was framed behind the fence. A position that
 * shows some of every part beats one that hides a part whole, then the most points seen wins, the earlier position
 * on a tie. Only the first SIGHT_MAX_PARTS are tested.
 */
export function clearestView(host: SightHost, from: readonly Vector3[], parts: readonly SightPart[]): { index: number; sight: FocusSight } {
  const tested = parts.slice(0, SIGHT_MAX_PARTS).map((p) => ({ id: p.id, points: sightPoints(p) }))
  const total = tested.reduce((n, t) => n + t.points.length, 0)
  let index = 0
  let bestParts = -1
  let bestPoints = -1
  let bestSeen: number[] = []
  for (let i = 0; i < from.length; i++) {
    const seen = tested.map((t) => t.points.filter((at) => inClearSight(host, from[i]!, at, t.id)).length)
    const shown = seen.filter((n) => n > 0).length
    const points = seen.reduce((a, b) => a + b, 0)
    if (shown > bestParts || (shown === bestParts && points > bestPoints)) {
      bestParts = shown
      bestPoints = points
      bestSeen = seen
      index = i
    }
    if (points === total) break
  }
  return {
    index,
    sight: {
      hidden: tested.flatMap((t, i) => (bestSeen[i]! < t.points.length ? [{ id: t.id, clear: Math.round((bestSeen[i]! / t.points.length) * 100) / 100 }] : [])),
      untested: parts.slice(SIGHT_MAX_PARTS).map((p) => p.id),
    },
  }
}
