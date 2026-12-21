import { fromTRS, ident, mul } from '../../core/geometry/affine'
import { glbNodeIndex, glbNodeSet, type MeshShapeLike } from '../../core/glbBox'
import type { Vec3 } from '../../core/rig/rigPose'
import type { MeshNodeSlide, MeshNodeSpin } from '../../core/parts/partPackage'
import { TransformedBounds } from './bounds'
import { drivenNode, type DrivenNode } from './nodeMotion'
import type { Mesh } from './mesh'

/** Decoded asset tables are immutable and shared by all links referring to one file. */
export interface ModelMaterial {
  name: string
  color: Vec3
  alpha: number
  metalness: number
  roughness: number
  doubleSided: boolean
  unlit: boolean
  blend: boolean
  image?: number
  normal?: number
  orm?: number
  emission?: number
  emissive?: Vec3
}
export interface Primitive {
  mesh: Mesh
  material: ModelMaterial
  tint: boolean
}
export interface Model {
  roots: number[]
  nodes: Array<{ name: string; matrix: number[]; children: number[]; mesh?: number }>
  meshes: Primitive[][]
  images: { mime: string; bytes: Uint8Array<ArrayBuffer> }[]
}

export interface PlacedMesh extends Primitive {
  name: string
  model: number[]
  motion?: DrivenNode
}

/** Whole files fit in their authored frame. A rig node starts at identity because the link supplies its pose. */
interface ModelShape extends MeshShapeLike {
  spinNodes?: MeshNodeSpin[]
  slideNodes?: MeshNodeSlide[]
}

export function modelMeshes(asset: Model, shape: ModelShape = {}): PlacedMesh[] {
  const out: PlacedMesh[] = []
  const { nodes, meshes } = asset
  const root = shape.node != null ? glbNodeIndex(nodes, shape.node) : -1
  const picked = shape.keepNode != null ? glbNodeIndex(nodes, shape.keepNode) : -1
  const hide = glbNodeSet(nodes, shape.hideNodes)
  const elsewhere = glbNodeSet(nodes, shape.drawnElsewhere)
  const drives = [...(shape.spinNodes ?? []), ...(shape.slideNodes ?? [])].map(d => ({ d, rows: glbNodeSet(nodes, d.nodes) }))
  if (shape.node != null && root < 0) return out
  const whole = shape.fitHeight && root < 0 ? new TransformedBounds() : undefined
  const axes: DrivenNode[] = []
  const walk = (i: number, parent: number[], keep: boolean, hidden: boolean, name: string, motion?: DrivenNode) => {
    const node = nodes[i]!
    const world = i === root ? ident() : mul(parent, node.matrix)
    const drive = drives.find(entry => entry.rows.has(i))?.d
    if (drive && Math.hypot(...drive.axis)) {
      motion = drivenNode(motion, drive, parent, i === root ? world : node.matrix)
      axes.push(motion)
    }
    const selected = keep || i === picked
    const omit = hidden || (i !== root && (hide.has(i) || (selected && i !== picked && elsewhere.has(i))))
    for (const part of node.mesh === undefined ? [] : meshes[node.mesh]!) {
      whole?.add(world, part.mesh)
      if (selected && !omit) out.push({ ...part, model: world, name: node.name || name, motion })
    }
    for (const child of node.children) walk(child, world, selected, omit, node.name || name, motion)
  }
  for (const i of root >= 0 ? [root] : asset.roots) walk(i, ident(), !shape.keepNode, false, '')
  let scale = shape.scale ?? 1
  const offset: Vec3 = [0, 0, 0]
  const bounds = whole?.finish()
  if (shape.fitHeight && bounds && bounds.max[1]! > bounds.min[1]!) {
    scale *= shape.fitHeight / (bounds.max[1]! - bounds.min[1]!)
    offset[0] = -(bounds.min[0]! + bounds.max[0]!) * scale / 2
    offset[1] = -bounds.min[1]! * scale
    offset[2] = -(bounds.min[2]! + bounds.max[2]!) * scale / 2
  }
  if (scale !== 1 || offset.some(Boolean)) {
    const fit = fromTRS(offset, undefined, [scale, scale, scale])
    for (const part of out) part.model = mul(fit, part.model)
    for (const axis of axes) axis.basis = mul(fit, axis.basis)
  }
  return out
}
