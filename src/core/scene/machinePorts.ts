import { conveyorLocalEnds } from '../conveyor/conveyorBeds'
import { partQuat } from '../frame'
import { normalizeAngle, quatFromYXZ, quatToYXZ } from '../math'
import { partLocalPorts } from '../parts/partPorts'
import { carryStand } from '../parts/partStand'
import { qApply, qConjugate, qMul, type Quat, type Vec3 } from '../rig/rigPose'
import { withSnapPose } from '../snap/snapCommit'
import { isOutputEnd } from '../snap/snapConveyor'
import { dirYaw } from '../snap/snapShared'
import type { PartInstance } from '../types'
import { isAncestor, partsById } from './hierarchy'
import { poseParts } from './offsetParts'

/** Local to the anchor, or the machine root. +X points out of the machine and +Y points up. */
export interface MachinePhysicalPort {
  anchor?: string
  /** Metres, including the elevation above the anchor. */
  position: Vec3
  /** X, Y and Z angles in radians, composed in the same YXZ order as a part. */
  rotation: Vec3
  direction: 'in' | 'out' | 'both'
  kind: string
  width?: number
  products?: string[]
}

export interface MachinePort {
  name: string
  physical?: MachinePhysicalPort
  protocol?: string
  /** Local variable of the attached PROGRAM, and the signal it mates with on the peer. */
  signals?: { name: string; variable: string; peer?: string }[]
}

export interface MachineEndpoint {
  root: string
  port: string
}

/** The project owns the relationship. Only Controller.links carry values at run time. */
export interface MachineConnection {
  id: string
  a: MachineEndpoint
  b: MachineEndpoint
  physical: boolean
  logical: boolean
  /** Additional one-way transport time between virtual PLCs. */
  delayMs?: number
}

// Port inspection and connection validation visit every anchor in the same scene snapshot.
const indexes = new WeakMap<readonly PartInstance[], ReadonlyMap<string, PartInstance>>()
function indexOfParts(parts: readonly PartInstance[]): ReadonlyMap<string, PartInstance> {
  let index = indexes.get(parts)
  if (!index) {
    index = partsById(parts)
    indexes.set(parts, index)
  }
  return index
}

function anchorOf(parts: readonly PartInstance[], root: string, id: string): PartInstance {
  const byId = indexOfParts(parts)
  if (!byId.has(root)) throw new Error(`Machine root "${root}" is missing.`)
  const anchor = byId.get(id)
  if (!anchor || !isAncestor(parts, root, id, byId)) {
    throw new Error(`Port anchor "${id}" is missing or outside machine "${root}".`)
  }
  return anchor
}

/** Seed the editable local frame from the same transfer faces used by snap and the line graph. */
export function suggestPhysicalPort(
  parts: readonly PartInstance[], root: string, anchor: string, direction: 'in' | 'out',
): MachinePhysicalPort {
  const part = anchorOf(parts, root, anchor)
  const end = conveyorLocalEnds(part).find((e) => isOutputEnd(part, e.end) === (direction === 'out'))
  const seat = end ?? partLocalPorts(part).find((p) => p.flow === direction || p.flow === 'both')
  if (!seat) {
    return { anchor, position: [0, 0, 0], rotation: [0, direction === 'in' ? Math.PI : 0, 0], direction, kind: 'generic' }
  }
  const gap = 'frame' in seat ? seat.frame : 0
  return {
    anchor,
    position: [seat.x + gap * seat.outX, seat.y ?? 0, seat.z + gap * seat.outZ],
    rotation: [0, normalizeAngle(dirYaw(seat.outX, seat.outZ)) || 0, 0],
    direction, kind: 'conveyor', width: 'faceWidth' in seat ? seat.faceWidth : seat.width,
  }
}

function frame(parts: readonly PartInstance[], root: string, p: MachinePhysicalPort) {
  const anchor = anchorOf(parts, root, p.anchor ?? root)
  const q = partQuat(anchor)
  const offset = qApply(q, p.position)
  const [x, y, z] = anchor.position
  const position: Vec3 = [x + offset[0], y + offset[1], z + offset[2]]
  return { position, q: qMul(q, quatFromYXZ(...p.rotation)) }
}

/** The port in world coordinates, or null for a logical interface without a physical seat. */
export function machinePortPose(parts: readonly PartInstance[], root: string, port: MachinePort): { position: Vec3; rotation: Vec3 } | null {
  if (!port.physical) return null
  const { position, q } = frame(parts, root, port.physical)
  return { position, rotation: quatToYXZ(...q) }
}

const METRE_TOLERANCE = 0.001
const ANGLE_TOLERANCE = 0.001

/** An omitted width or empty product list places no constraint on the other machine. */
export function physicalPortIssues(ap: MachinePort, bp: MachinePort): string[] {
  const a = ap.physical
  const b = bp.physical
  if (!a || !b) return ['Physical alignment requires two physical ports.']
  const issues: string[] = []
  if (a.direction === b.direction && a.direction !== 'both') {
    issues.push(`Both ports have direction "${a.direction}". One must receive and the other discharge.`)
  }
  if (a.kind.toUpperCase() !== b.kind.toUpperCase()) issues.push(`Incompatible connection types "${a.kind}" and "${b.kind}".`)
  if (a.width !== undefined && b.width !== undefined && Math.abs(a.width - b.width) > METRE_TOLERANCE + 1e-12) {
    issues.push(`Port widths differ (${a.width} m and ${b.width} m).`)
  }
  if (a.products?.length && b.products?.length) {
    const accepted = new Set(a.products.map((id) => id.toUpperCase()))
    if (!b.products.some((id) => accepted.has(id.toUpperCase()))) issues.push('The ports have no compatible products.')
  }
  return issues
}

// Turning about the port's own Y keeps the two top faces parallel even on a tilted mount.
const FACING: Quat = [0, 1, 0, 0]

/** Check the mating pose independently of protocol, width or product compatibility. */
export function portsAligned(
  parts: readonly PartInstance[], a: MachineEndpoint, ap: MachinePort, b: MachineEndpoint, bp: MachinePort,
): boolean {
  if (!ap.physical || !bp.physical || a.root === b.root) return false
  try {
    const left = frame(parts, a.root, ap.physical)
    const right = frame(parts, b.root, bp.physical)
    const [x, y, z] = left.position
    const [u, v, w] = right.position
    if (Math.hypot(x - u, y - v, z - w) > METRE_TOLERANCE) return false
    const turn = qMul(qMul(left.q, FACING), qConjugate(right.q))
    return Math.abs(turn[3]) >= Math.cos(ANGLE_TOLERANCE / 2)
  } catch {
    return false
  }
}

/** Seat B at A. The moved root and all its descendants receive one rigid transform. */
export function alignMachinePorts(
  parts: readonly PartInstance[], a: MachineEndpoint, ap: MachinePort, b: MachineEndpoint, bp: MachinePort,
): PartInstance[] {
  const issues = physicalPortIssues(ap, bp)
  if (issues.length) throw new Error(issues.join(' '))
  const byId = indexOfParts(parts)
  if (isAncestor(parts, a.root, b.root, byId) || isAncestor(parts, b.root, a.root, byId)) {
    throw new Error('Choose two separate machines to align.')
  }
  const target = frame(parts, a.root, ap.physical!)
  const from = frame(parts, b.root, bp.physical!)
  const turn = qMul(qMul(target.q, FACING), qConjugate(from.q))
  // Reconnecting seated machines should not accumulate rounding error on every child.
  if (Math.hypot(turn[0], turn[1], turn[2]) < 1e-12 &&
      target.position.every((v, i) => Math.abs(v - from.position[i]!) < 1e-12)) return parts.slice()
  const moved = poseParts(parts, [b.root], (root) => {
    const [x, y, z] = root.position
    const d = qApply(turn, [x - from.position[0], y - from.position[1], z - from.position[2]])
    const position: Vec3 = [target.position[0] + d[0], target.position[1] + d[1], target.position[2] + d[2]]
    const [rotationX, rotationY, rotationZ] = quatToYXZ(...qMul(turn, partQuat(root)))
    return withSnapPose(root, { position, rotationX, rotationY, rotationZ })
  })
  return moved.map((part, i) => part === parts[i] ? part : carryStand(part, part.position[1] - parts[i]!.position[1]))
}
