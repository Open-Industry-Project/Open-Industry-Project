// Conveyor packages declare their ends, flanks and ports. Rust chooses the
// mating pair and pose for dragging, line graphs and layout checks.
import { SNAP_CONVEYOR_END_MAX_TURN, SNAP_CONVEYOR_FLANK_MAX_TURN, SNAP_CONVEYOR_RELEASE, SNAP_CONVEYOR_TURN_COST, SNAP_CONVEYOR_VISIBLE_THRESHOLD, SNAP_HEIGHT_COST_WEIGHT } from '../types'
import type { PartInstance } from '../types'
import { conveyorSpeedOf, isConveyorReversed, conveyorSpeedParams } from '../conveyor/conveyorDirection'
import { rotateXZ as rotXZ } from '../transforms'
import { bedBodyBounds, bedOf, bedView, conveyorEndsOf, conveyorLocalEnds, isConveyorLike, partFootprint, resolveInclineRad } from '../parts/partGeometry'
import { partPortsOf, type WorldPort } from '../parts/partPorts'
import { rustConveyorSnap } from '../geometry/partGeometryKernel'
import { EPS } from './snapShared'
import type { SnapCandidate, SnapPose } from './snapFeatures'

export function snapConveyor(moving: PartInstance, proposed: SnapPose, target: PartInstance, holdJoin?: string): SnapCandidate | null {
  if (!isConveyorLike(target)) return null
  return solve(moving, proposed, target, holdJoin)
}

export function snapPorts(moving: PartInstance, proposed: SnapPose, target: PartInstance, holdJoin?: string): SnapCandidate | null {
  const ports = partPortsOf(target)
  return ports.length ? solve(moving, proposed, target, holdJoin, ports) : null
}

/** A named port can be joined from anywhere. Use the end requiring the least turn. */
export function joinPort(moving: PartInstance, proposed: SnapPose, target: PartInstance, name: string): SnapCandidate | null {
  const port = partPortsOf(target).find(p => p.name === name)
  return port ? solve(moving, proposed, target, undefined, [port], true) : null
}

function solve(moving: PartInstance, proposed: SnapPose, target: PartInstance, hold: string | undefined,
  ports?: readonly WorldPort[], named = false): SnapCandidate | null {
  const ends = conveyorLocalEnds(moving)
  if (!ends.length) return null
  const curved = isCurvedPart(target)
  const freeEnd = !ports && (curved || isCurvedPart(moving))
  // A curve's footprint includes the empty centre. It gives no extra reach.
  const fp = curved ? null : partFootprint(target)
  const cx = fp?.cx ?? 0, cz = fp?.cz ?? 0, hx = fp?.hx ?? 0, hz = fp?.hz ?? 0
  const rows = [
    ...proposed.position, proposed.rotationY, ...target.position, target.rotationY,
    cx - hx, cx + hx, cz - hz, cz + hz,
    hold === undefined ? SNAP_CONVEYOR_VISIBLE_THRESHOLD : SNAP_CONVEYOR_RELEASE,
    SNAP_CONVEYOR_END_MAX_TURN, SNAP_CONVEYOR_FLANK_MAX_TURN, SNAP_CONVEYOR_TURN_COST, SNAP_HEIGHT_COST_WEIGHT, EPS,
  ]
  for (const e of ends) rows.push(e.x, e.y ?? 0, e.z, e.outX, e.outZ, e.end === 'front' ? 1 : 2)

  const labels: string[] = []
  const mask = (label: string): number => {
    labels.push(label)
    return hold === undefined ? 3 : hold === `front -> ${label}` ? 1 : hold === `back -> ${label}` ? 2 : 0
  }
  // A square end stands on the host wall. A spur keeps its own flange clearance.
  const merge = bedOf(moving)?.sideMerge()
  const gap = (frame: number) => merge?.gap ?? (merge?.framedEnd ? frame : 0)
  if (ports) {
    const output = isOutputEnd(moving, 'front') ? 1 : 2
    for (const p of ports) {
      const accepts = p.flow === 'both' ? 3 : p.flow === 'out' ? 3 ^ output : output
      rows.push(p.x, p.y, p.z, p.outX, p.outZ, NaN, 0, gap(p.frame), mask(`port:${p.name}`) & accepts)
    }
  } else {
    for (const t of conveyorEndsOf(target)) {
      rows.push(t.x, t.y, t.z, t.outX, t.outZ, NaN, 0, 0, mask(`end:${t.end}`))
    }
    if (!freeEnd && merge) for (const f of straightFlanks(target)) {
      rows.push(0, target.position[1], f.z, f.outX, f.outZ, f.x0, f.x1, gap(f.frameOut), mask(`flank:${f.side}`))
    }
  }
  if (!labels.length) return null
  const fit = rustConveyorSnap(rows, ends.length, named ? 'turn' : freeEnd ? 'freeEnd' : 'cost')
  if (!fit) return null
  const end = ends[fit.end]!.end
  const label = labels[fit.socket]!
  const candidate: SnapCandidate = {
    pose: fit.pose, targetId: target.id, cost: fit.cost, junction: fit.junction, join: `${end} -> ${label}`,
  }
  if (ports) candidate.port = true
  // A curve can reverse its flow to keep the free end still. The authored speed stays unchanged.
  if (freeEnd && isOutputEnd(moving, end) === isOutputEnd(target, label === 'end:front' ? 'front' : 'back')) {
    const key = conveyorSpeedParams(moving).reverse
    if (key) candidate.paramOverrides = { [key]: !isConveyorReversed(moving) }
  }
  return candidate
}

/** one side-guard run of a straight target, in its local frame: x0..x1 along the bed at z, outward (world) */
interface Flank {
  side: 'left' | 'right'
  x0: number
  x1: number
  z: number
  outX: number
  outZ: number
  /** how far the bed's frame stands out past this flank (its outer wall face): where a square T's end is placed */
  frameOut: number
}

/**
 * The flanks a conveyor can side-merge onto (its bed's flanks): a straight's, a belt's, a turntable's.
 * A spur is not one: it is itself a merge, so it takes end joins only (checkLayout.ts warns). Nor is an
 * inclined bed: a side merge seats the mover flat at one height, but a tilted flank climbs along its length, so the
 * two surfaces would disagree across the whole mouth (16 cm over a 0.6 m mouth at 15 degrees). Elevation belongs
 * on straight runs joined end to end (docs/conveyor-incline.md); an inclined mover still merges onto a flat bed.
 */
function straightFlanks(target: PartInstance): Flank[] {
  const bed = bedOf(target)
  if (bed === null || bed.endJoinsOnly) return []
  const flanks = bed.flanks()
  if (flanks === null) return []
  if (resolveInclineRad(target) !== 0) return []
  const { x0, x1, hw, frameOut } = flanks
  const l = rotXZ(0, -1, target.rotationY)
  const r = rotXZ(0, 1, target.rotationY)
  // A machine from a model is wider than its bed. Where its body stands out past the bed's frame wall, that side of
  // the body is the flank, so a neighbour's end stands against the machine. On the bed's edge it stood inside the
  // machine's frame.
  const body = bedBodyBounds(target)
  const flank = (side: 'left' | 'right', out: { x: number; z: number }): Flank => {
    const sign = side === 'left' ? -1 : 1
    const edge = body ? body.width / 2 + sign * body.centerZ : 0
    return edge > hw + frameOut
      ? { side, x0, x1, z: sign * edge, outX: out.x, outZ: out.z, frameOut: 0 }
      : { side, x0, x1, z: sign * hw, outX: out.x, outZ: out.z, frameOut }
  }
  return [flank('left', l), flank('right', r)]
}

/** A curved conveyor - a built-in curved type or an SDK curved bed (a custom part with an `arc` handle), so an
 *  SDK curved conveyor routes through the curved free-end-stable snap the same way the built-in does. */
function isCurvedPart(part: PartInstance): boolean {
  return bedView(part, 'arc') !== null
}

/**
 * Output-end rule: a curve discharges at its exit (front) unless reversed - by a negative authored
 * speed or the snap's own `reverse` flag, which is why this reads the folded direction (conveyorDirection.ts)
 * rather than the raw param. A straight discharges at its front (reverse ignored).
 */
export function isOutputEnd(part: PartInstance, end: 'front' | 'back'): boolean {
  if (isCurvedPart(part)) {
    return (end === 'front') !== conveyorSpeedOf(part) < 0
  }
  return end === 'front'
}
