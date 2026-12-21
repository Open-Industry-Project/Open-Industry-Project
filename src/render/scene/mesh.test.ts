import { describe, expect, it } from 'vitest'
import { cross, fromTRS, minus } from '../../core/geometry/affine'
import { evalPartGeometry, resolvePartParams } from '../../core/geometry/geometryEval'
import { sweepProfileAlongX } from '../../core/geometry/meshDescription'
import { instantiatePartScript } from '../../core/parts/partScript'
import type { Vec3 } from '../../core/rig/rigPose'
import { examplePart } from '../parts/examplePart'
import { deformMesh, mesh, MeshCache, type Mesh, VERTEX_WORDS } from './mesh'
import { finish } from './surface'
import { SceneTable } from './table'

const tri = () => ({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] })

describe('mesh identity by content', () => {
  it('shares identical descriptions, including on a second lookup after an instance moves', () => {
    const cache = new MeshCache()
    const a = cache.get(tri())
    const table = new SceneTable<string>(1, true)
    const item = table.add('a', a, finish(0xff0000))
    table.move(item, fromTRS([2, 0, 0]))
    table.paint(item, finish(0x00ff00))
    expect(cache.get(tri())).toBe(a)
  })

  it('distinguishes every vertex channel, including changes that collide in the short key', () => {
    const cache = new MeshCache()
    const a = cache.get(tri())
    const variants = [
      { ...tri(), uvs: [0, 0, 1, 0, 0, 1] },
      { ...tri(), uvs: [0, 0, 1, 0, 0, 2] },
      { ...tri(), lightUvs: [0, 0, 1, 0, 0, 1] },
      { ...tri(), colors: [1, 0, 0, 1, 0, 0, 1, 0, 0] },
      { ...tri(), normals: [0, 1, 0, 0, 1, 0, 0, 1, 0] },
      { ...tri(), indices: [1, 2, 0] },
      { ...tri(), indices: [0, 1, 2, 0, 1, 2] },
    ]
    const shapes = new Set([a, ...variants.map(v => cache.get(v))])
    expect(shapes.size).toBe(variants.length + 1)
    expect(cache.get(tri())).toBe(a)
  })

  it('retains the prior mesh when a script mutates and re-emits a description', () => {
    const cache = new MeshCache(), description = tri()
    const before = cache.get(description)
    description.positions[3] = 2
    const after = cache.get(description)
    expect(before).not.toBe(after)
    expect(after.max[0]).toBe(2)
    expect(before.max[0]).toBe(1)
    expect(cache.get(description)).toBe(after)
    expect(cache.get(tri())).toBe(before)
  })
})

describe('mesh normals and vertex attributes', () => {
  // The faces contribute (0, 0, 8) and (6, 0, 0) at their shared edge.
  const positions = Float32Array.of(0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 3)
  const moved = Float32Array.of(0, 0, 0, 3, 0, 0, 0, 2, 0, 0, 0, -4)
  const indices = [0, 1, 2, 0, 2, 3]

  function column(values: Float32Array | Uint32Array, offset: number, count: number) {
    const result: number[] = []
    for (let i = offset; i < values.length; i += VERTEX_WORDS) result.push(...values.subarray(i, i + count))
    return result
  }

  function normals({ vertices }: Mesh) { return column(vertices, 3, 3) }

  function colors({ vertices }: Mesh) {
    return column(new Uint32Array(vertices.buffer, vertices.byteOffset, vertices.length), 10, 1)
  }

  it('weights shared normals by triangle area and clears the previous normals on deformation', () => {
    const shape = mesh({ positions, indices })
    const white = [0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff]
    expect(normals(shape)).toEqual([0.6, 0, 0.8, 0, 0, 1, 0.6, 0, 0.8, 1, 0, 0].map(Math.fround))
    expect(colors(shape)).toEqual(white)
    expect(deformMesh(shape, moved)).toBe(true)
    expect(normals(shape)).toEqual([-0.8, 0, 0.6, 0, 0, 1, -0.8, 0, 0.6, -1, 0, 0].map(Math.fround))
    expect(colors(shape)).toEqual(white)
    expect(shape.vertices).toEqual(mesh({ positions: moved, indices }).vertices)
  })

  it('preserves both UV channels and exact packed color bits even when they encode NaNs', () => {
    const shape = mesh({
      positions, indices,
      uvs: [0, 0, 0, 1, 1, 1, 1, 0],
      lightUvs: [0.25, 0.5, 0.75, 0.5, 0, 1, 1, 0],
      colors: [1, 1, 1, 1, 0.25, 0.5, 0.75, 1, 1, 0.5, 0, 0.25, 0, 0, 0, 0],
    })
    const packed = [0xffffffff, 0xffbf8040, 0x400080ff, 0]
    const uv = [0, 0, 0.25, 0.5, 0, 1, 0.75, 0.5, 1, 1, 0, 1, 1, 0, 1, 0]
    expect(colors(shape)).toEqual(packed)
    expect(column(shape.vertices, 6, 4)).toEqual(uv)
    deformMesh(shape, moved)
    expect(colors(shape)).toEqual(packed)
    expect(column(shape.vertices, 6, 4)).toEqual(uv)
  })

  it('leaves zero normals on collapsed triangles and unreferenced vertices', () => {
    const shape = mesh({ positions, indices: [0, 1, 2] })
    expect(normals(shape)).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0])
    deformMesh(shape, new Float32Array(positions.length))
    expect(normals(shape)).toEqual([...new Float32Array(positions.length)])
  })

  it('keeps supplied normals on load and on an unchanged position update', () => {
    const authored = [0, 1, 0, 1, 0, 0, 0, 0, -1, 0, -1, 0]
    const shape = mesh({ positions, indices, normals: authored })
    expect(normals(shape)).toEqual(authored)
    expect(deformMesh(shape, positions)).toBe(false)
    expect(normals(shape)).toEqual(authored)
  })
})

const deck: [number, number][] = [[-0.1, -0.5], [-0.1, 0.5], [0, 0.5], [0, -0.5]]

function checkNormalsAndBounds(shape: Mesh) {
  const { vertices, indices } = shape
  const points: Vec3[] = [], normals: Vec3[] = []
  for (let o = 0; o < vertices.length; o += VERTEX_WORDS) {
    points.push([vertices[o]!, vertices[o + 1]!, vertices[o + 2]!])
    normals.push([0, 0, 0])
  }
  for (let i = 0; i < indices.length; i += 3) {
    const ids = [indices[i]!, indices[i + 1]!, indices[i + 2]!]
    const [a, b, c] = ids.map(j => points[j]!)
    const face = cross(minus(c!, b!), minus(a!, b!))
    for (const id of ids) {
      const n = normals[id]!
      for (let j = 0; j < 3; j++) n[j] = Math.fround(n[j]! + face[j]!)
    }
  }
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const p of points) for (let a = 0; a < 3; a++) {
    min[a] = Math.min(min[a]!, p[a]!)
    max[a] = Math.max(max[a]!, p[a]!)
  }
  expect(shape.min).toEqual(min)
  expect(shape.max).toEqual(max)
  const center = min.map((x, i) => (x + max[i]!) / 2) as Vec3
  let r2 = 0
  const expected = new Float32Array(points.length * 3)
  const actual = new Float32Array(expected.length)
  for (const [i, n] of normals.entries()) {
    const inv = 1 / (Math.sqrt(n[0] ** 2 + n[1] ** 2 + n[2] ** 2) || 1)
    for (let j = 0; j < 3; j++) {
      expected[i * 3 + j] = n[j]! * inv
      actual[i * 3 + j] = vertices[i * VERTEX_WORDS + 3 + j]!
    }
    const d = minus(points[i]!, center)
    r2 = Math.max(r2, d[0] ** 2 + d[1] ** 2 + d[2] ** 2)
  }
  expect(actual).toEqual(expected)
  expect(shape.sphere).toEqual([...center, Math.sqrt(r2)])
}

describe('SDK mesh descriptions', () => {
  it('packs every position, UV, normal and triangle into the renderer format', () => {
    const data = sweepProfileAlongX(deck, [0, 3])
    const { vertices, indices } = mesh(data)
    expect(vertices).toHaveLength(16 * VERTEX_WORDS)
    expect(indices).toEqual(Uint32Array.from(data.indices))
    expect(indices).toHaveLength(24)
    for (let i = 0; i < 16; i++) {
      const j = i * VERTEX_WORDS
      expect(vertices.slice(j, j + 3)).toEqual(Float32Array.from(data.positions.slice(i * 3, i * 3 + 3)))
      expect(vertices.slice(j + 6, j + 8)).toEqual(Float32Array.from(data.uvs!.slice(i * 2, i * 2 + 2)))
      expect(Math.hypot(...vertices.slice(j + 3, j + 6))).toBeCloseTo(1, 5)
    }
  })

  it('refits normals and bounds without replacing buffers or modifying UVs and indices', () => {
    const data = sweepProfileAlongX(deck, [0, 1, 2, 3])
    const shape = mesh(data)
    const { vertices, indices, sphere } = shape
    const shifted = Float32Array.from(data.positions, (x, i) => i % 3 ? x : x + 10)
    shifted[1] = 0.25
    expect(deformMesh(shape, shifted)).toBe(true)
    expect(deformMesh(shape, shifted)).toBe(false)
    expect(shape.vertices).toBe(vertices)
    expect(shape.indices).toBe(indices)
    expect(shape.sphere).toBe(sphere)
    expect(shape.min[0]).toBe(10)
    expect(shape.vertices).toEqual(mesh({ ...data, positions: shifted }).vertices)
    checkNormalsAndBounds(shape)
  })

  it('rejects malformed geometry and refuses partial or non-finite updates before mutation', () => {
    const data = sweepProfileAlongX(deck, [0, 1])
    const shape = mesh(data)
    const before = shape.vertices.slice()
    expect(() => mesh({ ...data, indices: [0, 1, 65536] })).toThrow()
    expect(() => mesh({ ...data, indices: [0, 1] })).toThrow()
    expect(() => mesh({ ...data, positions: [1, 2, 3, 4] })).toThrow()
    expect(() => deformMesh(shape, new Float32Array(3))).toThrow()
    const bad = Float32Array.from(data.positions, x => x + 1)
    bad[bad.length - 1] = NaN
    expect(() => deformMesh(shape, bad)).toThrow()
    expect(shape.vertices).toEqual(before)
  })

  it('supports full 32-bit indices', () => {
    const shape = mesh({ positions: new Float32Array(65537 * 3), indices: [0, 1, 65536] })
    expect(shape.indices[2]).toBe(65536)
  })

  for (const id of ['oip.platform', 'oip.rack']) {
    it(`matches independent area normals and bounds on ${id}, before and after a resize`, () => {
      const { behavior } = examplePart(id)
      const specs = instantiatePartScript(behavior).def?.params ?? {}
      const base = resolvePartParams(specs, {})
      const at = (length: number) => evalPartGeometry(behavior, { ...base, length })!.filter(m => !m.instances)
      const first = at(base.length as number), next = at((base.length as number) + 0.013)
      expect(first.length).toBeGreaterThan(0)
      for (let i = 0; i < first.length; i++) {
        const shape = mesh(first[i]!.desc)
        checkNormalsAndBounds(shape)
        const after = next[i]!.desc
        if (first[i]!.desc.positions.length === after.positions.length) {
          deformMesh(shape, Float32Array.from(after.positions))
          checkNormalsAndBounds(shape)
        }
      }
    })
  }
})
