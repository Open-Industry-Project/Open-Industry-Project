import { column, fromTRS, inverse, mul, orientation, unit } from '../../core/geometry/affine'
import type { MeshNodeSlide, MeshNodeSpin } from '../../core/parts/partPackage'
import type { Vec3 } from '../../core/rig/rigPose'
import { rustNodeMotionOffset } from './sceneMeshKernel'

/** A named drive applies to the entire subtree, including unnamed descendants.
 * The axle inherits the parent's scale, but travel is in the node's own metres. */
export interface DrivenNode {
  parent?: DrivenNode
  drive: MeshNodeSpin | MeshNodeSlide
  basis: number[]
}

export function drivenNode(parent: DrivenNode | undefined, drive: MeshNodeSpin | MeshNodeSlide, above: number[], local: number[]): DrivenNode {
  const rest = fromTRS(column(local, 3), orientation(local))
  return { parent, drive, basis: mul(above, rest) }
}

/** One motion per named node and machine, shared by all its primitives. */
export class NodeMotion {
  private base: number[]
  private back: number[] | null
  private axis: Vec3
  private travel = 0
  private offset?: number[]
  readonly drive?: string
  changed = false
  transform?: number[]
  constructor(readonly node: DrivenNode, placement: number[], speed?: string, private parent?: NodeMotion) {
    this.drive = node.drive.speed ?? speed
    this.base = mul(placement, node.basis)
    this.back = inverse(this.base)
    this.axis = unit(node.drive.axis)
  }

  advance(speed: number, dt: number, travel?: number) {
    const { drive } = this.node
    const radius = 'radius' in drive ? drive.radius : 1
    const period = 'pitch' in drive ? drive.pitch : Math.PI * 2
    let next = this.travel
    if (this.back && radius > 0 && period > 0) {
      const phase = (travel === undefined ? this.travel + speed * dt / radius : travel / radius) % period
      next = phase < 0 ? phase + period : phase
    }
    this.changed = next !== this.travel || !!this.parent?.changed
    if (!this.changed) return
    if (next !== this.travel) {
      this.travel = next
      this.offset = rustNodeMotionOffset(this.base, this.back!, this.axis, 'pitch' in drive, this.travel)
    }
    const parent = this.parent?.transform
    this.transform = this.offset && parent ? mul(parent, this.offset) : this.offset ?? parent
  }

  reset() {
    this.changed = !!this.transform
    this.transform = this.offset = undefined
    this.travel = 0
  }
}
