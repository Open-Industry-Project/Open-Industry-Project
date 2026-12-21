import { runningSurfaceFlow, runningSurfaceNormal } from '../core/geometry/collisionShapes'
import type { ConveyorEntry, ConveyorSubShape } from '../core/geometry/collisionShapes'
import type { CargoPiece } from '../core/cargoBody'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { motionTrig } from '../core/motionTrig'
import { BOX_RESTITUTION, PALLET_SIZE } from '../core/types'
import { palletCollider } from '../core/pallet'
import { toteCollider } from '../core/tote'
import { axesAgree, type FacetAxes } from './conveyorContacts'
import type { Body, RigidWorld, Piece, Shape } from './rigidWorld'

export const GROUND_FRICTION = 0.6
export const BUILDING_FRICTION = 0.5

export function yaw(angle: number): Quat {
  return [0, motionTrig.sin(angle / 2), 0, motionTrig.cos(angle / 2)]
}

export function buildPalletShape(length: number, width: number, height: number = PALLET_SIZE[1]): Shape {
  const c = palletCollider(length, width, height)
  const parts: Piece[] = [{ kind: 'box', half: [length / 2, c.deckThickness / 2, width / 2],
    pos: [0, height / 2 - c.deckThickness / 2, 0] }]
  for (const b of c.blocks) parts.push({ kind: 'box', half: [b.hx, height / 2, b.hz], pos: [b.x, 0, b.z] })
  for (const r of c.runners) {
    const y = -height / 2 + r.thickness / 2
    parts.push(r.along === 'z'
      ? { kind: 'box', half: [r.halfWidth, r.thickness / 2, width / 2], pos: [r.at, y, 0] }
      : { kind: 'box', half: [length / 2, r.thickness / 2, r.halfWidth], pos: [0, y, r.at] })
  }
  return parts
}

export function buildPartCargoShape(pieces: readonly CargoPiece[]): Shape {
  return pieces.map(p => ({ kind: p.shape, pos: p.pos, quat: p.quat,
    half: p.shape === 'cylinder' ? [p.radius, p.halfHeight, p.radius] : p.half }))
}

export function buildToteShape(length: number, height: number, width: number): Shape {
  return toteCollider(length, height, width).map(p => ({ kind: 'box', half: p.half, pos: p.center }))
}

export function makeBoxShape(hx: number, hy: number, hz: number): Shape {
  return [{ kind: 'box', half: [hx, hy, hz] }]
}

export function compoundConveyorShape(subs: readonly ConveyorSubShape[]) {
  const entries: ConveyorEntry[] = []
  const slots = new Map<ConveyorEntry, number[]>()
  const axes: FacetAxes[] = []
  const shape: Piece[] = []
  for (const s of subs) {
    let facet = 0
    if (s.entry) {
      const n = runningSurfaceNormal(s)
      const f = runningSurfaceFlow(s)
      const local: FacetAxes = { n: [n.x, n.y, n.z], f: [f.x, f.y, f.z] }
      const group = slots.get(s.entry)
      facet = group?.find(i => axesAgree(axes[i - 1], local)) ?? 0
      if (!facet) {
        facet = entries.push(s.entry)
        axes.push(local)
        if (group) group.push(facet)
        else slots.set(s.entry, [facet])
      }
    }
    shape.push({ kind: s.box ? 'box' : 'hull', half: s.box ? [s.box.hx, s.box.hy, s.box.hz] : [0, 0, 0],
      points: s.hull, facet, pos: [s.lx, s.ly, s.lz], quat: [s.qx, s.qy, s.qz, s.qw] })
  }
  return { shape, entries, axes }
}

export function createKinematicBoxQuat(system: RigidWorld, hx: number, hy: number, hz: number, position: Vec3, rotation: Quat, friction: number): Body {
  return system.add({ kind: 'kinematic', shape: makeBoxShape(hx, hy, hz), position, rotation, friction })
}

export function makeCargoBody(system: RigidWorld, shape: Shape, x: number, y: number, z: number, rotation: number | Quat,
  mass: number, friction: number): Body | null {
  if (system.full) return null
  return system.add({ kind: 'dynamic', shape, position: [x, y, z], rotation: typeof rotation === 'number' ? yaw(rotation) : rotation,
    mass, friction, restitution: BOX_RESTITUTION })
}

export function destroyBody(system: RigidWorld, body: Body): void {
  system.remove(body)
}
