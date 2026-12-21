// The face engine for findSnap (snapFeatures.ts): 'face' mounts onto a host's footprint faces, and the
// generic flush placement against them.

import { SNAP_FACE_MIN_Y_OVERLAP, SNAP_FACE_THRESHOLD, SNAP_ROTATION_COST_WEIGHT } from '../types'
import type { PartInstance } from '../types'
import { normalizeAngle } from '../math'
import { rotateXZ as rotXZ } from '../transforms'
import { rustSnapFaceMount } from '../geometry/partGeometryLayout'
import type { SnapMount } from '../parts/partApi'
import { isConveyorLike, mountYOffset, partFootprint, toWorldXZ } from '../parts/partGeometry'
import { bodyOverlapsXZ, flushOnEdges, posedClone, rectMoverFaces, type WorldEdge } from './snapShared'
import type { SnapCandidate, SnapFaceName, SnapPose } from './snapFeatures'

// --- the face engine: implicit footprint faces ('face' mounts + generic flush) ---

/**
 * The four vertical side faces of a part's footprint box in world space (honouring the tail-origin `cx`
 * offset), plus the box's world Y extent - the implicit `'face'` surface every part advertises. Null when the
 * footprint is degenerate (a group container, an unresolved package, a flat decal thinner than the overlap
 * minimum), which is what keeps those out of the face engine entirely.
 */
function footprintWorldEdges(part: PartInstance): { edges: WorldEdge[]; y0: number; y1: number; cx: number; cz: number; hx: number; hz: number } | null {
  const fp = partFootprint(part)
  if (fp.hx < 0.01 || fp.hz < 0.01) return null
  const y0 = part.position[1] + fp.y0
  const y1 = part.position[1] + fp.y1
  if (y1 - y0 < SNAP_FACE_MIN_Y_OVERLAP) return null
  const cx = fp.cx ?? 0
  const cz = fp.cz ?? 0
  const local = [
    { a: { x: cx + fp.hx, z: cz - fp.hz }, b: { x: cx + fp.hx, z: cz + fp.hz }, out: { x: 1, z: 0 } },
    { a: { x: cx - fp.hx, z: cz + fp.hz }, b: { x: cx - fp.hx, z: cz - fp.hz }, out: { x: -1, z: 0 } },
    { a: { x: cx - fp.hx, z: cz + fp.hz }, b: { x: cx + fp.hx, z: cz + fp.hz }, out: { x: 0, z: 1 } },
    { a: { x: cx + fp.hx, z: cz - fp.hz }, b: { x: cx - fp.hx, z: cz - fp.hz }, out: { x: 0, z: -1 } },
  ]
  const edges = local.map((e) => {
    const a = toWorldXZ(part, e.a.x, e.a.z)
    const b = toWorldXZ(part, e.b.x, e.b.z)
    const o = rotXZ(e.out.x, e.out.z, part.rotationY)
    return { ax: a.x, az: a.z, bx: b.x, bz: b.z, outX: o.x, outZ: o.z }
  })
  return { edges, y0, y1, cx, cz, hx: fp.hx, hz: fp.hz }
}

/** the face names matching Rust `snap_face_mount` face indices */
const FACE_NAMES: readonly SnapFaceName[] = ['+X', '-X', '+Z', '-Z', 'top']

/** how far under a host's top a seat still counts as on it (m) */
const TOP_REACH = 0.01

/**
 * A `'face'` mount: the device seats on a face of the target's footprint box. Every part advertises its four
 * side faces and its top implicitly, with no host declaration. A seat over the host in plan, at its top or above,
 * takes the top (a console's desk): the device lies with local +Z up (`face: 'out'`) or down, turned to the
 * quarter turn about the host nearest the proposed yaw. A conveyor has no top face, since its top is the bed.
 * Otherwise it takes the nearest side face.
 */
export function snapFaceMount(
  moving: PartInstance,
  proposed: SnapPose,
  target: PartInstance,
  mount: SnapMount,
): SnapCandidate | null {
  if (target.type !== 'part') return null
  const hit = rustSnapFaceMount({
    px: proposed.position[0], py: proposed.position[1], pz: proposed.position[2],
    pyaw: proposed.rotationY,
    tiltX: proposed.rotationX ?? moving.rotationX ?? 0,
    tiltZ: proposed.rotationZ ?? moving.rotationZ ?? 0,
    mFp: partFootprint(posedClone(moving, proposed)),
    atX: mount.at[0], atY: mount.at[1], atZ: mount.at[2],
    yOffset: mountYOffset(mount, moving),
    outwardOffset: mount.outwardOffset ?? 0,
    faceOut: mount.face === 'out',
    tx: target.position[0], ty: target.position[1], tz: target.position[2], tyaw: target.rotationY,
    tFp: partFootprint(target),
    isConveyor: isConveyorLike(target),
    faceThreshold: SNAP_FACE_THRESHOLD,
    rotWeight: SNAP_ROTATION_COST_WEIGHT,
    topReach: TOP_REACH,
    minYOverlap: SNAP_FACE_MIN_Y_OVERLAP,
  })
  if (!hit) return null
  return {
    pose: { position: [hit.x, hit.y, hit.z], rotationY: hit.ry, rotationX: hit.rx, rotationZ: hit.rz },
    targetId: target.id,
    cost: hit.cost,
    junction: { x: hit.jx, y: hit.jy, z: hit.jz },
    override: hit.override,
    face: FACE_NAMES[hit.faceIdx]!,
    ...(mount.attach ? { attach: true } : {}),
  }
}

/**
 * Ambient face-flush, for a mover whose package declares `snap: { flush: true }` (crates, pallets, racks -
 * parts that get tiled): its footprint box is placed flush against the nearest vertical face of a neighbour
 * part's footprint box, through {@link flushOnEdges} with corner-flush always on (a small crate aligns a shared
 * corner with a bigger one). Y is kept from the proposal (the floor/leg rest resolvers own height), but the two
 * boxes must overlap vertically to engage, so a floor decal or a part on another storey never snaps to a box that
 * only lines up in plan. The engage gate is the tight face threshold, not the 3 m structural gate, so a box snaps
 * only when brought close.
 */
export function snapFaceFlush(moving: PartInstance, proposed: SnapPose, target: PartInstance): SnapCandidate | null {
  if (target.type !== 'part') return null
  // A conveyor is a flush target only while the mover is clear of its bed in plan: a box approaching the
  // flank (or an inclined bed's frame - the footprint's Y extent grows with the tilt) butts it like any
  // other face, but a part steered over the bed - a spawner hovering on the belt tail, cargo being dropped
  // onto the belt - must never be pulled to the flank; those flows keep their rest-on-surface placement.
  if (isConveyorLike(target) && bodyOverlapsXZ(moving, proposed, target)) return null
  const host = footprintWorldEdges(target)
  if (!host) return null
  const fm = partFootprint(moving)
  if (fm.hx < 0.01 || fm.hz < 0.01) return null
  const py = proposed.position[1]
  const m0 = py + fm.y0
  const m1 = py + fm.y1
  if (Math.min(m1, host.y1) - Math.max(m0, host.y0) < SNAP_FACE_MIN_Y_OVERLAP) return null
  const best = flushOnEdges(proposed, target.rotationY, host.edges, rectMoverFaces(fm.cx ?? 0, fm.hx, fm.hz, fm.cz ?? 0), SNAP_FACE_THRESHOLD, true)
  if (best === null) return null
  return {
    pose: { position: [best.x, py, best.z], rotationY: normalizeAngle(best.yaw) },
    targetId: target.id,
    cost: best.move + SNAP_ROTATION_COST_WEIGHT * best.rot,
    junction: { x: best.jx, y: (Math.max(m0, host.y0) + Math.min(m1, host.y1)) / 2, z: best.jz },
  }
}
