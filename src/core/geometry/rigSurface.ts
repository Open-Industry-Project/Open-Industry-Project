import type { MeshDescription } from '../parts/partApi'
import type { RigSurfaceShape, SurfaceCoordinate, Vec3Tuple } from '../parts/partPackage'
import { createGeometryBuilder } from './geometryBuilder'
import { cross, minus } from './affine'

type Pair = [number, number]
type Params = Readonly<Record<string, unknown>>

// A project can contain baked links received from another host. Check the
// operation and allocation bounds even when this host did not compile it.
function requireShape(test: boolean, message: string): void {
  if (!test) throw Error(message)
}

function rows<T extends unknown[]>(values: T[], width: number, min: number, max: number): T[] {
  requireShape(Array.isArray(values) && values.length >= min && values.length <= max &&
    values.every(v => Array.isArray(v) && v.length === width), `Expected ${min} to ${max} rows of ${width} coordinates`)
  return values
}

function area(a: Pair, b: Pair, c: Pair): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

// The cap triangulator needs a simple polygon. Check again after resizing,
// since changing one coordinate can collapse an edge or cross a neighbour.
function prepareProfile(profile: Pair[]): Pair[] {
  let signed = 0
  for (let i = 0; i < profile.length; i++) {
    const a = profile[i]!, b = profile[(i + 1) % profile.length]!
    requireShape(a[0] !== b[0] || a[1] !== b[1], 'Omit repeated profile points')
    signed += a[0] * b[1] - a[1] * b[0]
    for (let j = i + 2; j < profile.length; j++) {
      if (!i && j === profile.length - 1) continue
      const c = profile[j]!, d = profile[(j + 1) % profile.length]!
      if (Math.max(a[0], b[0]) < Math.min(c[0], d[0]) || Math.max(c[0], d[0]) < Math.min(a[0], b[0]) ||
          Math.max(a[1], b[1]) < Math.min(c[1], d[1]) || Math.max(c[1], d[1]) < Math.min(a[1], b[1])) continue
      requireShape(area(a, b, c) * area(a, b, d) > 0 || area(c, d, a) * area(c, d, b) > 0, 'Profile edges cannot cross')
    }
  }
  requireShape(signed !== 0, 'A profile needs nonzero area')
  return signed < 0 ? profile.reverse() : profile
}

function build(shape: RigSurfaceShape, params: Params, keys: Set<string>): MeshDescription {
  function coord(v: SurfaceCoordinate): number {
    let n: unknown = v
    if (typeof v === 'object' && v !== null) {
      requireShape(typeof v.param === 'string' && !!v.param && !(v.param in Object.prototype) &&
        Number.isFinite(v.scale) && Number.isFinite(v.add) && Number.isFinite(v.value), 'Invalid surface parameter binding')
      keys.add(v.param)
      const value = params[v.param]
      n = typeof value === 'number' ? value * v.scale + v.add : v.value
    }
    if (typeof n !== 'number' || !Number.isFinite(Math.fround(n))) throw Error('Expected a finite surface coordinate')
    return n
  }
  const r = shape.recipe
  const g = createGeometryBuilder()
  if (r.kind === 'mesh') {
    const points = rows(r.vertices, 3, 3, 512)
    const vertices = points.map(([x, y, z]): Vec3Tuple => [coord(x), coord(y), coord(z)])
    const uv = r.uv === undefined ? undefined : rows(r.uv, 2, points.length, points.length)
    const mesh = g.surface()
    vertices.forEach(([x, y, z], i) => mesh.vertex(x, y, z, uv ? coord(uv[i]![0]) : 0, uv ? coord(uv[i]![1]) : 0))
    for (const tri of rows(r.triangles, 3, 1, 1024)) {
      requireShape(tri.every(n => Number.isInteger(n) && n >= 0 && n < vertices.length), 'Invalid mesh vertex index')
      const [a, b, c] = tri
      const normal = cross(minus(vertices[b]!, vertices[a]!), minus(vertices[c]!, vertices[a]!))
      requireShape(Math.hypot(...normal) > 0, 'A mesh triangle needs nonzero area')
      mesh.triangle(a, b, c)
    }
    return mesh.build()
  }
  const profile = prepareProfile(rows(r.profile, 2, 3, 64).map(([x, y]) => [coord(x), coord(y)]))
  if (r.kind === 'extrude') {
    requireShape(['x', 'y', 'z'].includes(r.axis), 'An extrusion axis must be x, y or z')
    const from = coord(r.from), to = coord(r.to)
    requireShape(from !== to, 'Extrusion needs two different endpoints')
    return g.extrude(profile, from, to, { axis: r.axis })
  }
  if (r.kind === 'curve') {
    const curve = rows(r.rows, 3, 1, 64).map(([extent, radius, rise]) => [coord(extent), coord(radius), coord(rise)])
    requireShape(curve.every(v => Math.abs(v[1]!) < 1000), 'Absolute radius must be below 1000 m')
    const path = g.sweptPath(curve)
    requireShape(path.length >= 2, 'Expected positive row extents and at most 32 turns')
    return g.sweep(profile, path, { caps: true })
  }
  requireShape(r.kind === 'sweep', 'Expected an extrusion, sweep, curve or mesh')
  const path = rows(r.path, 3, 2, 256).map(([x, y, z]): Vec3Tuple => [coord(x), coord(y), coord(z)])
  requireShape(path.every((p, i) => i === 0 || p.some((n, k) => n !== path[i - 1]![k])), 'Adjacent path stations must be distinct')
  return g.sweep(profile, path, { caps: true, frame: 'transport' })
}

interface Surface {
  desc: MeshDescription
  min: Vec3Tuple
  max: Vec3Tuple
  inputs: Map<string, unknown>
}
const last = new WeakMap<RigSurfaceShape, Surface>()

// Placement, render and headless checks can share the same tessellation. Only
// retain the latest dimensions so dragging a handle cannot grow this cache.
export function rigSurface(shape: RigSurfaceShape, params: Params): Surface {
  const hit = last.get(shape)
  if (hit) {
    let same = true
    for (const [key, value] of hit.inputs) if (params[key] !== value) { same = false; break }
    if (same) return hit
  }
  const keys = new Set<string>()
  const desc = build(shape, params, keys)
  const min: Vec3Tuple = [Infinity, Infinity, Infinity], max: Vec3Tuple = [-Infinity, -Infinity, -Infinity]
  // The renderer bounds the vertex buffer, including vertices shared by faces.
  for (let index = 0; index < desc.positions.length; index += 3) {
    for (let axis = 0; axis < 3; axis++) {
      const x = desc.positions[index + axis]!
      requireShape(Number.isFinite(Math.fround(x)), 'A generated mesh coordinate is outside the supported range')
      min[axis] = Math.min(min[axis]!, x)
      max[axis] = Math.max(max[axis]!, x)
    }
  }
  const inputs = new Map<string, unknown>()
  for (const key of keys) inputs.set(key, params[key])
  const value = { desc, min, max, inputs }
  last.set(shape, value)
  return value
}
