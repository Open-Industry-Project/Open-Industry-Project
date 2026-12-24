import { PARCEL_TRIANGLES, PARCEL_VERTICES } from '../../core/parcelMesh'
import { cross, minus, unit } from '../../core/geometry/affine'
import type { Vec3 } from '../../core/rig/rigPose'
import { rustDeformMesh, rustFitSphere, rustPackMesh, rustPrimitive } from './sceneMeshKernel'

/** Indexed triangles, in local metres. A Mesh is immutable and can be instanced across parts. */
export interface Mesh {
  vertices: Float32Array
  indices: Uint32Array
  min: Vec3
  max: Vec3
  sphere: [number, number, number, number]
}

export interface Triangles {
  positions: ArrayLike<number>
  indices?: ArrayLike<number>
  normals?: ArrayLike<number>
  uvs?: ArrayLike<number>
  lightUvs?: ArrayLike<number>
  colors?: ArrayLike<number>
}

/** position, normal, two UV channels and packed linear vertex colour */
export const VERTEX_WORDS = 11

export function packedMesh(data: { vertices: Float32Array; indices: Uint32Array; min: Vec3; max: Vec3 }): Mesh {
  const sphere: Mesh['sphere'] = [0, 0, 0, -1]
  return {
    vertices: data.vertices,
    indices: data.indices,
    min: data.min,
    max: data.max,
    get sphere() {
      if (sphere[3] < 0) {
        const s = rustFitSphere(this.vertices, this.min, this.max)
        sphere[0] = s[0]; sphere[1] = s[1]; sphere[2] = s[2]; sphere[3] = s[3]
      }
      return sphere
    },
  }
}

export function mesh(data: Triangles): Mesh {
  const n = data.positions.length / 3
  if (!Number.isInteger(n) || !n) throw Error('A mesh needs XYZ positions')
  const indices = data.indices ? new Uint32Array(data.indices) : Uint32Array.from({ length: n }, (_, i) => i)
  return packedMesh({ ...rustPackMesh(data.positions, indices, data.normals, data.uvs, data.lightUvs, data.colors), indices })
}

/** Parcel draws use XYZ directly. Editing, bounds and scene repacking can still
 * request a complete mesh, even after the incoming frame has been transferred. */
export class ParcelMesh implements Mesh {
  readonly positions: Float32Array
  private readonly full: Mesh
  private pending = false

  readonly indices = PARCEL_TRIANGLES

  constructor(points: Float32Array) {
    if (points.length !== PARCEL_VERTICES * 3) throw Error('Invalid parcel mesh')
    this.positions = points.slice()
    this.full = mesh({ positions: points, indices: this.indices })
  }

  update(points: Float32Array) {
    if (points.length !== this.positions.length) throw Error('Changed parcel vertex count')
    let moved = false
    for (let i = 0; i < points.length; i++) {
      if (!Number.isFinite(points[i])) throw Error('Non-finite parcel positions')
      if (points[i] !== this.positions[i]) moved = true
    }
    if (moved) {
      this.positions.set(points)
      this.pending = true
    }
    return moved
  }

  private get data() {
    if (this.pending) {
      deformMesh(this.full, this.positions)
      this.pending = false
    }
    return this.full
  }
  get vertices() { return this.data.vertices }
  get min() { return this.data.min }
  get max() { return this.data.max }
  get sphere() { return this.data.sphere }
}

export function deformMesh(target: Mesh, positions: Float32Array) {
  const res = rustDeformMesh(target.vertices, target.indices, positions)
  if (!res.moved) return false
  target.min[0] = res.min![0]
  target.min[1] = res.min![1]
  target.min[2] = res.min![2]
  target.max[0] = res.max![0]
  target.max[1] = res.max![1]
  target.max[2] = res.max![2]
  const s = target.sphere
  s[0] = res.sphere![0]
  s[1] = res.sphere![1]
  s[2] = res.sphere![2]
  s[3] = res.sphere![3]
  return true
}

/** Build independent faces for authored primitives with flat edges and distinct UV seams. */
export class Faces {
  readonly positions: number[] = []
  readonly normals: number[] = []
  readonly indices: number[] = []
  readonly uvs: number[] = []

  quad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, u = 1, v = 1) {
    const start = this.positions.length / 3
    const n = unit(cross(minus(b, a), minus(c, a)))
    this.positions.push(...a, ...b, ...c, ...d)
    this.normals.push(...n, ...n, ...n, ...n)
    this.uvs.push(0, 0, u, 0, u, v, 0, v)
    this.indices.push(start, start + 1, start + 2, start, start + 2, start + 3)
  }
}

/** Unit height along Y. Radius is one. */
export function cylinder(segments = 32, top = 1, bottom = 1): Mesh {
  return packedMesh(rustPrimitive(4, [segments, top, bottom]))
}

export const CUBE = packedMesh(rustPrimitive(0))
export const BOX_EDGES = packedMesh(rustPrimitive(1))
export const CYLINDER = cylinder()

function sameWords(a: Uint32Array, b: Uint32Array) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export class MeshCache {
  private buckets = new Map<string, WeakRef<Mesh>[]>()
  private sweep?: MapIterator<[string, WeakRef<Mesh>[]]>

  // A resize can generate a distinct key on every pointer event. Inspect one other
  // bucket on insert so keys can be collected even if the shape never returns.
  private prune() {
    if (this.buckets.size < 64) return
    const entry = (this.sweep ??= this.buckets.entries()).next()
    if (entry.done) { this.sweep = undefined; return }
    const [key, list] = entry.value
    for (let j = list.length - 1; j >= 0; j--) if (!list[j]!.deref()) list.splice(j, 1)
    if (!list.length) this.buckets.delete(key)
  }

  get(desc: Triangles & Required<Pick<Triangles, 'indices'>>) {
    const p = desc.positions
    const key = [p.length, desc.indices.length, p[0], p[p.length >> 1], p[p.length - 1]].join('|')
    let list = this.buckets.get(key)
    const next = mesh(desc)
    const bits = new Uint32Array(next.vertices.buffer)
    if (!list) {
      this.prune()
      this.buckets.set(key, list = [])
    }
    for (let j = list.length - 1; j >= 0; j--) {
      const old = list[j]!.deref()
      if (!old) { list.splice(j, 1); continue }
      const prior = new Uint32Array(old.vertices.buffer)
      if (sameWords(bits, prior) && sameWords(next.indices, old.indices)) return old
    }
    list.push(new WeakRef(next))
    return next
  }
}
