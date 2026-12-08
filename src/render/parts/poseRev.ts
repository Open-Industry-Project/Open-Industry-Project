import type { Object3D } from 'three'

/**
 * The single write point for per-part pose changes; structureRev.ts is the same for structure. A part
 * visual bumps `userData.poseRev` whenever a content update moves a transform in its subtree without a
 * structural rebuild: the apply() reflow/refresh/rebuild in sdkPart.ts, and the runtime rig mutators
 * that move nodes outside apply() (applyJoints/applySubPoses, squash relax, beam stretch; sdk/rig.ts and its rig*.ts modules).
 * A frozen (matrix-static) part reports this way so view.ensureFreshPose re-bakes its frozen world
 * matrices instead of rendering them stale.
 *
 * Bumping through here also advances a module-global epoch, so the per-frame "did any frozen part's
 * pose move?" check (view.updateWorldMatrices) is an O(1) integer compare instead of an O(parts)
 * sweep of two megamorphic userData reads per frozen entry every idle frame. Never write
 * userData.poseRev directly anywhere else: that would move a part's counter without the epoch, and
 * the epoch consumer would skip its re-bake (the data moves but the pixels don't).
 *
 * A mutator that knows which nodes it moved names them (`nodes`). When every bump since the last bake named its
 * nodes, the view re-bakes and refreshes only those subtrees (takeMovedNodes): a machine drawn from a large model
 * with one moving axis is a hundred meshes, and re-posing and refreshing all of them each frame was most of what a
 * running line cost the main thread. A bump that names none means the whole subtree.
 */

let epoch = 1

/** per root: the nodes moved since the last take, or 'all' once any bump named none */
const moved = new WeakMap<Object3D, Object3D[] | 'all'>()

/**
 * Bump `root.userData.poseRev` (the per-part counter) and the global epoch. `nodes`: every node whose own transform
 * or drawn instances this change moved, when the caller knows them all. Their descendants are implied.
 */
export function bumpPoseRev(root: Object3D, nodes?: readonly Object3D[]): void {
  root.userData.poseRev = ((root.userData.poseRev as number) ?? 0) + 1
  epoch++
  if (!nodes) {
    moved.set(root, 'all')
    return
  }
  const seen = moved.get(root)
  if (seen === 'all') return
  if (!seen) {
    moved.set(root, [...nodes])
    return
  }
  for (const n of nodes) if (!seen.includes(n)) seen.push(n)
}

/**
 * The nodes moved under `root` since the last take, or null when the whole subtree may have moved (a bump that named
 * none, or a pose counter moved with no bump recorded). Forgets them: the caller bakes what it is handed.
 */
export function takeMovedNodes(root: Object3D): readonly Object3D[] | null {
  const seen = moved.get(root)
  if (seen === undefined) return null
  moved.delete(root)
  return seen === 'all' ? null : seen
}

/** monotonic global epoch: moves whenever any visual's poseRev is bumped */
export function visualPoseEpoch(): number {
  return epoch
}
