// A mesh link's `spinNodes` (core partPackage.ts MeshNodeSpin): named nodes of the loaded model turn about an axis
// through their own origin, at the surface speed over the radius. A machine from a model has its rollers, drums and
// sprockets as nodes, and this turns them as modelled, with no link, joint or servo each. The node's own transform
// turns, so teeth and keyways go round, unlike a bank's turning grain (bankSpin.ts).

import { Quaternion, Vector3 } from 'three'
import type { Object3D } from 'three'
import type { MeshNodeSpin } from '../../../core/parts/partPackage'
import { nodeNamed } from './materials'

/** one turning node: its rest rotation, the unit axle in its own frame, the radius, the value that drives it */
export interface NodeSpin {
  node: Object3D
  rest: Quaternion
  axis: Vector3
  radius: number
  speed: string
  angle: number
}

const _q = new Quaternion()

/**
 * The spins of the nodes `spinNodes` names under `inst`, the instance a mesh link draws. A name the instance does
 * not hold (carved out, or misspelt) gives none: check-part reports it. `speedKey` is the conveyor's speed param,
 * for an entry that names no speed. A turning node's meshes leave the static pool, which holds what never moves.
 */
export function collectNodeSpins(inst: Object3D, spinNodes: readonly MeshNodeSpin[], speedKey: string | undefined): NodeSpin[] {
  const out: NodeSpin[] = []
  for (const sp of spinNodes) {
    const axis = new Vector3(sp.axis[0], sp.axis[1], sp.axis[2])
    if (!(axis.lengthSq() > 0) || !(sp.radius > 0)) continue
    axis.normalize()
    for (const name of sp.nodes) {
      const node = nodeNamed(inst, name)
      if (!node || out.some((o) => o.node === node)) continue
      node.traverse((o) => {
        delete o.userData.poolUnit
      })
      out.push({ node, rest: node.quaternion.clone(), axis, radius: sp.radius, speed: sp.speed ?? speedKey ?? '', angle: 0 })
    }
  }
  return out
}

/**
 * Advance every spin by `dt` at the speed `speedOf` reads for it (m/s at the radius), and pose its node: the rest
 * rotation, then the turn about the axle. True when a node moved.
 */
export function advanceNodeSpins(spins: readonly NodeSpin[], speedOf: (name: string) => number, dt: number): boolean {
  let moved = false
  for (const s of spins) {
    const v = speedOf(s.speed)
    if (v === 0) continue
    s.angle = (s.angle + (v / s.radius) * dt) % (Math.PI * 2)
    s.node.quaternion.copy(s.rest).multiply(_q.setFromAxisAngle(s.axis, s.angle))
    moved = true
  }
  return moved
}

/**
 * Put every turned node back as modelled. A stopped part shows the document, and a keyed pulley or a sprocket left
 * at the angle a run ended on would not. True when a node moved.
 */
export function restNodeSpins(spins: readonly NodeSpin[]): boolean {
  let moved = false
  for (const s of spins) {
    if (s.angle === 0) continue
    s.angle = 0
    s.node.quaternion.copy(s.rest)
    moved = true
  }
  return moved
}
