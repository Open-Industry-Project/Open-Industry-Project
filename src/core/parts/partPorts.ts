// A part's ports: where cargo enters or leaves it besides a bed's two ends (PartPort, partPackage.ts). The one place
// a declared port becomes a point and a direction, part-local and in the world, for the snap, the checks and the
// tools.
import type { PartInstance } from '../types'
import { foldedRef } from '../rig/rigPose'
import type { RigParams } from '../rig/rigPose'
import { rotateXZ, toWorldXZ } from '../transforms'
import { memoByParams } from './partMemo'
import { getPackage } from './partRegistry'
import { resolvePartParams } from './partScript'

/** a port resolved for one placed part, in that part's own frame */
export interface LocalPort {
  name: string
  x: number
  /** height above the part's origin */
  y: number
  z: number
  /** unit direction out of the part, in plan */
  outX: number
  outZ: number
  flow: 'in' | 'out' | 'both'
  width: number
  /** how far a frame stands out past the port */
  frame: number
}

/** a port of a placed part, in the world */
export interface WorldPort extends LocalPort {
  partId: string
}

const NONE: readonly LocalPort[] = Object.freeze([])

/** The ports a part declares, with its params applied. Empty for a part that declares none. */
export const partLocalPorts = memoByParams(function partLocalPortsUncached(part: PartInstance): readonly LocalPort[] {
  if (part.type !== 'part') return NONE
  const pkg = getPackage(part.packageId)
  if (!pkg?.ports?.length) return NONE
  const params = resolvePartParams(pkg.params, part.params as unknown as Parameters<typeof resolvePartParams>[1]) as unknown as RigParams
  return pkg.ports.map((p) => {
    const at: [number, number, number] = [p.at[0], p.at[1], p.at[2]]
    for (const ref of p.atParams ?? []) {
      const v = foldedRef(at[ref.axis], ref, params)
      if (v !== null) at[ref.axis] = v
    }
    const len = Math.hypot(p.out[0], p.out[1]) || 1
    return { name: p.name, x: at[0], y: at[1], z: at[2], outX: p.out[0] / len, outZ: p.out[1] / len, flow: p.flow ?? 'both', width: p.width ?? 0.5, frame: p.frame ?? 0 }
  })
})

/** A placed part's ports in the world: each point turned and moved with the part (yaw only, as a bed's ends are). */
export function partPortsOf(part: PartInstance): WorldPort[] {
  const local = partLocalPorts(part)
  if (local.length === 0) return []
  return local.map((p) => {
    const at = toWorldXZ(part, p.x, p.z)
    const out = rotateXZ(p.outX, p.outZ, part.rotationY)
    return { ...p, partId: part.id, x: at.x, y: part.position[1] + p.y, z: at.z, outX: out.x, outZ: out.z }
  })
}
