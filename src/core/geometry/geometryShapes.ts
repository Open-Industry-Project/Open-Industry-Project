// Pack SDK options into the numeric inputs for the Rust shape builders.

import { buildShape, GeometryBudgetError, MAX_DESCRIPTION_VERTICES, transformPositions } from './meshKernel'
import type { MeshDescription } from '../parts/partApi'

type V2 = readonly [number, number]
type V3 = readonly [number, number, number]
/** the axis a lathe turns about / an extrusion runs along */
export type ShapeAxis = 'x' | 'y' | 'z'
/** a box face: its axis and side */
export type BoxFace = 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+'

// ---- bevelBox ---------------------------------------------------------------------------------------------

/**
 * An axis-aligned box with every edge chamfered by `bevel`: 6 faces, 12 edge strips, 8 corner triangles, all flat.
 * An edge is chamfered only where both of its faces are; `square` names faces that meet a neighbour flush (a
 * housing sitting on a slab), so their edges stay square instead of cutting a groove the real part doesn't have.
 */
export function bevelBoxDescription(size: V3, center: V3, bevel: number, square: readonly BoxFace[] = []): MeshDescription {
  let mask = 0
  for (const face of square) {
    const bit = ['x-', 'x+', 'y-', 'y+', 'z-', 'z+'].indexOf(face)
    if (bit >= 0) mask |= 1 << bit
  }
  return buildShape('bevelBox', [size[0], size[1], size[2], center[0], center[1], center[2], bevel, mask])
}

function axisIndex(axis: ShapeAxis | undefined): number {
  return axis === 'x' ? 0 : axis === 'z' ? 2 : 1
}

export interface LatheOptions {
  /** facets around the axis (default 16) */
  segments?: number
  /** the axis turned about (default 'y') */
  axis?: ShapeAxis
  /** a point on the axis (default the origin) */
  center?: V3
  /** angle of the first facet vertex, radians (default 0) */
  startAngle?: number
  /** round within each profile segment (default true); false = flat facets, e.g. a hex bolt head */
  smooth?: boolean
}

/**
 * A surface of revolution from a profile of `[radius, height]` pairs (height measured along the axis from
 * `center`). Walk the profile with the outside on your right (radius to the right, height up): up an outer wall,
 * inward across a top face, down an inner bore. A point with radius 0 closes that end: flat if its neighbour is
 * at the same height (a cap), pointed otherwise (a cone tip). Round within each segment, creased between them.
 * Facet angles, with a the facet angle: axis 'z' puts radius r at (r·cos a, r·sin a); 'y' at (r·cos a, ·, r·sin a);
 * 'x' at (·, r·cos a, r·sin a).
 */
export function latheDescription(profile: readonly V2[], opts: LatheOptions = {}): MeshDescription {
  if (profile.length > MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(profile.length)
  const data = new Float64Array(7 + profile.length * 2)
  data.set([axisIndex(opts.axis), Math.max(3, Math.floor(opts.segments ?? 16)),
    +(opts.smooth !== false), opts.startAngle ?? 0, ...(opts.center ?? [0, 0, 0])])
  for (let i = 0; i < profile.length; i++) {
    data[7 + 2 * i] = profile[i]![0]
    data[8 + 2 * i] = profile[i]![1]
  }
  return buildShape('lathe', data)
}

/**
 * A closed round cylinder of `radius` and full `height`, centred at `center` along `axis` (default 'y'): flat caps,
 * smooth wall. The lathe of the obvious profile, here because it is the cutter a bore or a pin hole needs most.
 */
export function cylinderDescription(radius: number, height: number, center: V3 = [0, 0, 0], opts: { axis?: ShapeAxis; segments?: number } = {}): MeshDescription {
  return buildShape('cylinder', [radius, height, center[0], center[1], center[2],
    axisIndex(opts.axis), Math.max(3, Math.floor(opts.segments ?? 24))])
}

// ---- extrude ----------------------------------------------------------------------------------------------

export interface ExtrudeOptions {
  /** the axis the outline is extruded along (default 'z'); the outline's (a, b) span the other two, in x, y, z order */
  axis?: ShapeAxis
  /** holes through the plate, each a simple polygon inside the outline (their walls stay square) */
  holes?: readonly (readonly V2[])[]
  /** chamfer on the outline's edges, both faces (default 0) */
  bevel?: number
  /** outline edges left square (edge i runs outline[i] → outline[i+1]) - where the plate meets a neighbour flush */
  square?: readonly number[]
}

// Length-prefix each ring so coordinates, including signed zero, travel unchanged.
function plate(outline: readonly V2[], from: number, to: number, opts: ExtrudeOptions, axis: number): MeshDescription {
  const rings = [outline, ...(opts.holes ?? [])]
  const square = opts.square ?? []
  let points = 0
  for (const ring of rings) points += ring.length
  if (points > MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(points)
  const data = new Float64Array(5 + square.length + rings.length + 2 * points)
  data.set([axis, from, to, opts.bevel ?? 0, square.length])
  data.set(square, 5)
  let at = 5 + square.length
  for (const ring of rings) {
    data[at++] = ring.length
    for (const point of ring) {
      data[at++] = point[0]
      data[at++] = point[1]
    }
  }
  return buildShape('extrude', data)
}

/**
 * A flat plate: the 2-D `outline` (any simple polygon, concave allowed) extruded from `from` to `to` along the
 * axis, with optional `holes` and an edge `bevel`. Faces are flat, walls face out of the solid (into a hole).
 */
export function extrudeDescription(outline: readonly V2[], from: number, to: number, opts: ExtrudeOptions = {}): MeshDescription {
  return plate(outline, from, to, opts, axisIndex(opts.axis ?? 'z'))
}

/** Axis 3 returns only the bridged face in the XY plane. */
export function triangulateWithHoles(outline: readonly V2[], holes: readonly (readonly V2[])[]): { points: V2[]; triangles: [number, number, number][] } {
  const { positions, indices } = plate(outline, 0, 0, { holes }, 3)
  const points: V2[] = []
  const triangles: [number, number, number][] = []
  for (let i = 0; i < positions.length; i += 3) points.push([positions[i]!, positions[i + 1]!])
  for (let i = 0; i < indices.length; i += 3) triangles.push([indices[i]!, indices[i + 1]!, indices[i + 2]!])
  return { points, triangles }
}

// ---- transform --------------------------------------------------------------------------------------------

/**
 * Scale, rotate, then translate a description - author in whatever units and orientation a drawing gives, map
 * once. `rotate` is a unit quaternion [x, y, z, w] (a turn never flips a face). Scales must be positive: a negative
 * one mirrors, which reverses every face's winding (build the mirrored piece directly, or turn it half round).
 */
export function transformDescription(desc: MeshDescription, opts: { scale?: number | V3; rotate?: readonly [number, number, number, number]; translate?: V3 }): MeshDescription {
  const s: V3 = typeof opts.scale === 'number' ? [opts.scale, opts.scale, opts.scale] : (opts.scale ?? [1, 1, 1])
  if (!(s[0] > 0 && s[1] > 0 && s[2] > 0)) throw new Error('transform: scale must be positive (a mirror would turn every face inside out)')
  const vertices = desc.positions.length / 3
  if (vertices > MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(vertices)
  const data = new Float64Array(10 + desc.positions.length)
  data.set([...s, ...(opts.rotate ?? [0, 0, 0, 1]), ...(opts.translate ?? [0, 0, 0])])
  data.set(desc.positions, 10)
  const positions = transformPositions(data)
  return { positions, uvs: [...desc.uvs], indices: [...desc.indices] }
}
