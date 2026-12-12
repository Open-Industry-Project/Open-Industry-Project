// A mesh link's `spinNodes` (core partPackage.ts MeshNodeSpin): named nodes of the loaded model turn about an axis
// through their own origin, at the surface speed over the radius. A machine from a model has its rollers, drums and
// sprockets as nodes, and this turns them as modelled, with no link, joint or servo each. The node's own transform
// turns, so teeth and keyways go round, unlike a bank's turning grain (bankSpin.ts).
//
// `slideNodes` (MeshNodeSlide) are the other half: a node that slides along an axis and goes back a pitch each time
// it has moved one, a modular belt's top or a chain's links. A node turns or slides with a drive, nothing more.

import { Quaternion, Vector3 } from 'three'
import type { Object3D } from 'three'
import type { MeshNodeSlide, MeshNodeSpin } from '../../../core/parts/partPackage'
import { nodeNamed } from './materials'

/**
 * One moving node and the value that drives it. A turning node keeps its rest rotation, its unit axle in its own
 * frame and its radius, and `angle` is how far it has turned. A sliding node keeps its rest position, the unit
 * direction in its parent's frame and its pitch, and `angle` is how far it has slid within the pitch.
 */
export interface NodeSpin {
  node: Object3D
  rest: Quaternion
  axis: Vector3
  radius: number
  speed: string
  angle: number
  /** set for a sliding node */
  slide?: { restPos: Vector3; pitch: number }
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

/** The slides of the nodes `slideNodes` names under `inst`, as {@link collectNodeSpins} collects the turns. */
export function collectNodeSlides(inst: Object3D, slideNodes: readonly MeshNodeSlide[], speedKey: string | undefined): NodeSpin[] {
  const out: NodeSpin[] = []
  for (const sl of slideNodes) {
    const local = new Vector3(sl.axis[0], sl.axis[1], sl.axis[2])
    if (!(local.lengthSq() > 0) || !(sl.pitch > 0)) continue
    local.normalize()
    for (const name of sl.nodes) {
      const node = nodeNamed(inst, name)
      if (!node || out.some((o) => o.node === node)) continue
      node.traverse((o) => {
        delete o.userData.poolUnit
      })
      // the axis is in the node's own frame, and its position is in its parent's
      const axis = local.clone().applyQuaternion(node.quaternion)
      out.push({ node, rest: node.quaternion.clone(), axis, radius: 1, speed: sl.speed ?? speedKey ?? '', angle: 0, slide: { restPos: node.position.clone(), pitch: sl.pitch } })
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
    if (s.slide) {
      const p = s.slide.pitch
      s.angle = (((s.angle + v * dt) % p) + p) % p
      s.node.position.copy(s.slide.restPos).addScaledVector(s.axis, s.angle)
    } else {
      s.angle = (s.angle + (v / s.radius) * dt) % (Math.PI * 2)
      s.node.quaternion.copy(s.rest).multiply(_q.setFromAxisAngle(s.axis, s.angle))
    }
    moved = true
  }
  return moved
}

/**
 * Put every turned or slid node back as modelled. A stopped part shows the document, and a keyed pulley or a
 * sprocket left at the angle a run ended on would not. True when a node moved.
 */
export function restNodeSpins(spins: readonly NodeSpin[]): boolean {
  let moved = false
  for (const s of spins) {
    if (s.angle === 0) continue
    s.angle = 0
    if (s.slide) s.node.position.copy(s.slide.restPos)
    else s.node.quaternion.copy(s.rest)
    moved = true
  }
  return moved
}
