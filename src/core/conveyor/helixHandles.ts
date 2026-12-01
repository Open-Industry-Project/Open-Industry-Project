// The spiral conveyor's viewport handles (a `helix` handle on the rise param of a 'helix' bed, docs/part-gizmos.md):
// where each dot sits, the value a drag reads off the pointer, and the conveyors that follow a moved end. The render
// layer draws and picks the dots; the editor clamps the value to the param's range and commits one undo step.
//
//   rise         over the outlet, HELIX_RISE_LIFT above its surface; dragged up and down. Turns stay, the pitch follows.
//   turns        on the rim at the outlet lead's root; dragged round the column to any angle, swinging the outlet with
//                the inlet held, held at a quarter turn within HELIX_TURN_SNAP_DEG of one while part snap is on. The
//                rise stays.
//   inletAngle   on the rim at the inlet lead's root; dragged round the column, swinging the inlet with the outlet held:
//                the part turns about its column by the drag and the turns change by the opposite amount
//                (helixInletSwing). Its inlet heading holds at a quarter turn the same way.
//   innerRadius  on the inner edge half a turn before the outlet, high above the move gizmo at the origin and away from
//                the outlet's dots; dragged across the ramp. The width stays.
//   width        on the outer edge at the same place. The inner radius stays.
//   inletLead    HELIX_LEAD_LIFT over the inlet lead's tip, above the move gizmo's arrows at the inlet height; dragged
//                along the lead. Only when the bed names `inletLeadParam`.
//   outletLead   over the outlet lead's tip, the same way, `outletLeadParam`.

import type { PartInstance } from '../types'
import { rotateXZ, toWorldXZ } from '../transforms'
import { getPackage } from '../parts/partRegistry'
import { bedView, conveyorEndsOf, isConveyorLike, type PartEnd } from './conveyorBeds'
import { isCargoPart } from '../frame'
import { partFootprint } from '../parts/partGeometry'
import { subtreeIds } from '../scene/hierarchy'
import { helixCentreRadius, helixEnds, helixHeightAt, helixPoint, helixSweep, type HelixSpec } from './helixPath'

export type HelixHandleKind = 'rise' | 'turns' | 'innerRadius' | 'width' | 'inletLead' | 'outletLead' | 'inletAngle'

/** how far the rise dot floats over the outlet surface, clear of the guards */
export const HELIX_RISE_LIFT = 0.35
/** how far the lead dots float over their tips, and the turns dot stands outside the outer edge (m) */
export const HELIX_LEAD_LIFT = 0.2
export const HELIX_TURNS_OUT = 0.08
/** a turns drag within this many degrees of a quarter turn lands on it, while part snap is on */
export const HELIX_TURN_SNAP_DEG = 5

export interface HelixGizmo {
  spec: HelixSpec
  /** the param each handle writes; a lead the bed does not name has no dot */
  keys: Record<HelixHandleKind, string | undefined>
}

/** The handles of a part whose bed is a helix and whose rise param declares a `helix` handle, else null. */
export function helixGizmoOf(part: PartInstance): HelixGizmo | null {
  if (part.type !== 'part') return null
  const spec = bedView(part, 'helix')
  const pkg = getPackage(part.packageId)
  const h = pkg?.conveyor?.helix
  if (!spec || !h || pkg?.params[h.heightParam]?.handle?.kind !== 'helix') return null
  return {
    spec,
    // the inlet swing writes the turns too (with the part's yaw)
    keys: { rise: h.heightParam, turns: h.turnsParam, innerRadius: h.innerRadiusParam, width: h.widthParam, inletLead: h.inletLeadParam, outletLead: h.outletLeadParam, inletAngle: h.turnsParam },
  }
}

/** the angle the radius dots sit at: half a turn before the outlet (half the sweep on a short one) */
function radiusDotAngle(s: HelixSpec): number {
  const T = helixSweep(s)
  return T - Math.min(Math.PI, T / 2)
}

/** a dot's place, part-local */
export function helixHandleLocal(s: HelixSpec, h: HelixHandleKind): { x: number; y: number; z: number } {
  const T = helixSweep(s)
  switch (h) {
    case 'rise': {
      const p = helixPoint(s, T, helixCentreRadius(s))
      return { x: p.x, y: p.y + HELIX_RISE_LIFT, z: p.z }
    }
    case 'turns':
      return helixPoint(s, T, s.innerRadius + s.width + HELIX_TURNS_OUT)
    case 'inletAngle':
      return helixPoint(s, 0, s.innerRadius + s.width + HELIX_TURNS_OUT)
    case 'innerRadius':
      return helixPoint(s, radiusDotAngle(s), s.innerRadius)
    case 'width':
      return helixPoint(s, radiusDotAngle(s), s.innerRadius + s.width)
    case 'inletLead':
    case 'outletLead': {
      const e = helixEnds(s)[h === 'inletLead' ? 'back' : 'front']
      return { x: e.x, y: e.y + HELIX_LEAD_LIFT, z: e.z }
    }
  }
}

/**
 * The line a lead dot drags along, part-local: from the ramp's end (lead 0) out along the end's outward plan
 * direction, at the dot's height, so the distance along it is the lead.
 */
export function helixLeadLine(s: HelixSpec, h: 'inletLead' | 'outletLead'): { x: number; y: number; z: number; dx: number; dz: number } {
  const e = helixEnds(s)[h === 'inletLead' ? 'back' : 'front']
  const lead = h === 'inletLead' ? s.leadIn : s.leadOut
  return { x: e.x - e.outX * lead, y: e.y + HELIX_LEAD_LIFT, z: e.z - e.outZ * lead, dx: e.outX, dz: e.outZ }
}

/**
 * The part-local height of the plane a dot is dragged across (the turns and radius dots), or null for the rise and
 * lead dots, which are dragged along a line.
 */
export function helixHandlePlaneY(s: HelixSpec, h: HelixHandleKind): number | null {
  if (h === 'rise' || h === 'inletLead' || h === 'outletLead') return null
  if (h === 'turns') return s.height
  if (h === 'inletAngle') return 0
  return helixHeightAt(s, radiusDotAngle(s))
}

/**
 * The turns a pointer at part-local plan point (lx, lz) asks for: the outlet's bearing moved to the pointer's, by the
 * shorter way from `from` (the turns the drag stands at now, so a drag round the column keeps counting). Continuous.
 */
export function helixTurnsAt(s: HelixSpec, lx: number, lz: number, from: number): number {
  const hand = s.ccw ? 1 : -1
  const T = from * 2 * Math.PI
  const bearing = Math.atan2(-hand * lz, lx)
  let d = bearing - T
  d -= 2 * Math.PI * Math.round(d / (2 * Math.PI))
  return (T + d) / (2 * Math.PI)
}

/**
 * How far round the column a pointer at part-local plan point (lx, lz) asks the inlet to swing, in radians of flow
 * angle (positive along the flow): the pointer's bearing measured from the inlet, the shorter way. The drag adds these
 * up as the part turns under it.
 */
export function helixInletAngleAt(s: HelixSpec, lx: number, lz: number): number {
  const hand = s.ccw ? 1 : -1
  return Math.atan2(-hand * lz, lx)
}

/**
 * A swing of the inlet by `swing` radians of flow angle with the outlet held where it is: the part turns about its
 * column (its yaw) and the ramp loses as much turn as the inlet moved along it. `held` true holds the inlet's
 * heading on a quarter turn of the world within HELIX_TURN_SNAP_DEG of one. The turns are clamped to [minTurns,
 * maxTurns], and the swing with them, so the outlet never moves.
 */
export function helixInletSwing(s: HelixSpec, yaw: number, swing: number, minTurns: number, maxTurns: number, held: boolean): { yaw: number; turns: number } {
  const hand = s.ccw ? 1 : -1
  let to = yaw + hand * swing
  if (held) {
    const q = Math.round(to / (Math.PI / 2)) * (Math.PI / 2)
    if ((Math.abs(to - q) * 180) / Math.PI <= HELIX_TURN_SNAP_DEG) to = q
  }
  let d = hand * (to - yaw)
  const turns = Math.min(Math.max(s.turns - d / (2 * Math.PI), minTurns), maxTurns)
  d = (s.turns - turns) * 2 * Math.PI
  return { yaw: yaw + hand * d, turns }
}

/** `turns` held on the nearest quarter turn when within HELIX_TURN_SNAP_DEG of it */
export function helixSnapTurns(turns: number): number {
  const q = Math.round(turns * 4) / 4
  return Math.abs(turns - q) * 360 <= HELIX_TURN_SNAP_DEG ? q : turns
}

/** the inner radius or width a pointer at part-local plan point (lx, lz) asks for */
export function helixRadialValue(s: HelixSpec, h: 'innerRadius' | 'width', lx: number, lz: number): number {
  const r = Math.hypot(lx, lz)
  return h === 'innerRadius' ? r : r - s.innerRadius
}

/** two ends that meet: the same place within 3 cm, facing each other */
function mated(a: PartEnd, b: PartEnd): boolean {
  return Math.hypot(a.x - b.x, a.z - b.z) < 0.03 && Math.abs(a.y - b.y) < 0.03 && a.outX * b.outX + a.outZ * b.outZ < -0.9
}

/** a part's footprint as a world box: plan corners turned by its yaw, and its height range */
function worldBox(p: PartInstance): { x0: number; x1: number; z0: number; z1: number; y0: number; y1: number } {
  const fp = partFootprint(p)
  const b = { x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity, y0: p.position[1] + fp.y0, y1: p.position[1] + fp.y1 }
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const w = toWorldXZ(p, (fp.cx ?? 0) + sx * fp.hx, (fp.cz ?? 0) + sz * fp.hz)
      b.x0 = Math.min(b.x0, w.x)
      b.x1 = Math.max(b.x1, w.x)
      b.z0 = Math.min(b.z0, w.z)
      b.z1 = Math.max(b.z1, w.z)
    }
  }
  return b
}

/**
 * The parts riding a conveyor that is carried: its soft-parented subtree, and every other part that is neither a
 * conveyor nor cargo whose footprint overlaps the conveyor's (a spawner over its infeed, a despawner past its end).
 * Neither a spawner nor a despawner snaps to a conveyor, so nothing parents them to it.
 */
function ridersOf(parts: readonly PartInstance[], conveyor: PartInstance, skip: ReadonlySet<string>): PartInstance[] {
  const ids = new Set(subtreeIds(parts, [conveyor.id]))
  const c = worldBox(conveyor)
  for (const p of parts) {
    if (ids.has(p.id) || skip.has(p.id) || p.type !== 'part' || isConveyorLike(p) || isCargoPart(p)) continue
    const b = worldBox(p)
    if (b.x0 < c.x1 && b.x1 > c.x0 && b.z0 < c.z1 && b.z1 > c.z0 && b.y0 < c.y1 + 1.5 && b.y1 > c.y0) ids.add(p.id)
  }
  ids.delete(conveyor.id)
  return parts.filter((p) => ids.has(p.id) && !skip.has(p.id))
}

/**
 * The conveyors butted to an end of `before` that the edit to `after` moved, each carried with that end: turned by
 * the end's change of heading about it and moved with it, so the joint stays made. The parts riding each one (its
 * subtree, a spawner over it, a despawner at its end: {@link ridersOf}) go with it. Only parts in `parts` other
 * than the edited one are looked at; the result is the moved copies.
 */
export function carryButtedConveyors(parts: readonly PartInstance[], before: PartInstance, after: PartInstance): PartInstance[] {
  const was = conveyorEndsOf(before)
  const now = conveyorEndsOf(after)
  const out: PartInstance[] = []
  const moved = new Set<string>([before.id])
  for (const e0 of was) {
    const e1 = now.find((e) => e.end === e0.end)
    if (!e1) continue
    const turn = Math.atan2(-e1.outZ, e1.outX) - Math.atan2(-e0.outZ, e0.outX)
    if (Math.hypot(e1.x - e0.x, e1.y - e0.y, e1.z - e0.z) < 1e-6 && Math.abs(turn) < 1e-9) continue
    const carry = (p: PartInstance): void => {
      const rel = rotateXZ(p.position[0] - e0.x, p.position[2] - e0.z, turn)
      out.push({ ...p, position: [e1.x + rel.x, p.position[1] + e1.y - e0.y, e1.z + rel.z], rotationY: p.rotationY + turn } as PartInstance)
      moved.add(p.id)
    }
    for (const p of parts) {
      if (moved.has(p.id) || !conveyorEndsOf(p).some((e) => mated(e, e0))) continue
      carry(p)
      for (const r of ridersOf(parts, p, moved)) carry(r)
    }
  }
  return out
}
