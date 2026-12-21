import type { InstanceTransform, MeshDescription, MeshPart } from '../parts/partApi'
import { meshShape } from './drawKernel'

export const MAX_DESCRIPTION_VERTICES = 200_000
export const MAX_DESCRIPTION_INDICES = MAX_DESCRIPTION_VERTICES * 6

// SDK requests use the shape tags in engine/drawing/src/mesh.rs.
const modes = { box: 1, lathe: 2, cylinder: 3, bevelBox: 4, merge: 6, surface: 7, loft: 8, extrude: 9, triangulate: 10, subtract: 14 }

export class GeometryBudgetError extends Error {
  constructor(requested: number) {
    super(`geometry exceeds the vertex budget: ${requested} > ${MAX_DESCRIPTION_VERTICES}`)
    this.name = 'GeometryBudgetError'
  }
}

// Error::report in engine/drawing/src/mesh.rs. Failed calls have no mesh payload.
const errors: Readonly<Record<number, string>> = {
  1: 'Invalid drawing instruction',
  2: 'Drawing exceeded the instruction budget. Check that its loops end, or use fewer holes and profile points',
  3: 'Invalid drawing coordinate',
  5: 'Drawing exceeds the index budget',
  6: 'Drawing exceeds the instance budget',
  7: 'Expected positive box dimensions',
  8: 'Expected non-negative lathe radius',
  9: 'Expected a unit rotation quaternion',
  10: 'Expected a positive scale. A vec3 after the position is a scale, not a rotation',
  11: 'Invalid instance transform',
  12: 'Expected an instanced mesh',
  13: 'Face index must refer to an existing vertex in this mesh',
  14: 'Nothing was drawn on this mesh. Give it omitEmpty: true if it can be empty',
  15: 'A drawing surface needs at least one face',
  16: 'A mesh triangle needs nonzero area',
  17: 'Invalid mesh coordinate',
  20: 'subtract: the cut splits into more than 400000 pieces; use fewer facets or fewer cutters',
  21: 'Expected distinct extrusion ends and a non-negative bevel',
  22: 'Expected positive swept path extents and step, radius magnitude under 1000 m and at most 32 turns',
  23: 'An array or mesh index must be a whole number inside the array',
  24: 'Drawing exceeds the vertex budget of 800000 for all its meshes',
  25: 'Expected lathe axis "x", "y" or "z" and 3 to 256 whole segments',
}

function failure(data: Float64Array): Error {
  const code = -data[0]!
  if (code === 4) return new GeometryBudgetError(data[1]!)
  if (code !== 18 && code !== 19) return Error(errors[code] ?? 'Invalid mesh result')
  const what = !data[1] ? 'solid' : data[2] === 1 ? 'cutter' : 'cutter ' + data[1]
  if (code === 19) return Error(`subtract: the ${what} encloses no volume: it is flat, or inside out (its faces point in)`)
  return Error(`subtract: the ${what} is not a closed surface, so it has no inside: it is open, or some of its faces point in and some out. A sweep or loft needs { caps: true } and a counter-clockwise profile; a lathe profile must start and end on the axis`)
}

function check(data: Float64Array, lines?: readonly number[]) {
  if (data[0] === 0) return
  const error: Error & { scriptLine?: number } = failure(data)
  // A drawing adds the place of the failure to the end.
  const line = lines?.[data[data.length - 1]!]
  if (line) error.scriptLine = line
  throw error
}

function numbers(data: Float64Array, start: number, length: number): number[] {
  const out: number[] = []
  // Appending blocks avoids slow writes to holes under SES lockdown.
  let i = start
  const end = start + length
  for (; i + 16 <= end; i += 16) {
    out.push(data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!,
      data[i + 4]!, data[i + 5]!, data[i + 6]!, data[i + 7]!,
      data[i + 8]!, data[i + 9]!, data[i + 10]!, data[i + 11]!,
      data[i + 12]!, data[i + 13]!, data[i + 14]!, data[i + 15]!)
  }
  for (; i < end; i++) out.push(data[i]!)
  return out
}

// The public SDK gets independent arrays. No view into engine memory escapes.
export class MeshReader {
  private at = 1
  constructor(private readonly data: Float64Array, lines?: readonly number[]) { check(data, lines) }

  // A conveyor can emit a different number of guards and panels at each placement.
  conveyor(spurBelt: boolean): MeshPart[] {
    const finishes = ['belt', 'frame', 'guard', 'guard', 'leg', 'bolt', 'roller', 'roller', 'mesh', 'gapfill', 'guard', 'guard'] as const
    const parts: MeshPart[] = []
    const count = this.data[this.at++]!
    for (let i = 0; i < count; i++) {
      const kind = this.data[this.at++]!, radius = this.data[this.at++]!
      const { desc, instances } = this.read(spurBelt)
      const part: MeshPart = { desc, finish: finishes[kind - 1]! }
      if (kind === 3 || kind === 11 || kind === 12) part.collision = 'box'
      if (kind === 11 || kind === 12) part.sideGuard = kind === 11 ? 'left' : 'right'
      if (radius) part.spin = { axis: [0, 0, -1], radius }
      if (kind === 8 || kind === 9) part.castShadow = false
      if (kind === 9) part.material = 'band'
      // An empty bank must stay empty or the template appears at the origin.
      if (instances.length || (spurBelt && kind === 1) || (kind >= 7 && kind <= 9)) part.instances = instances
      parts.push(part)
    }
    return parts
  }

  read(spurBelt = false) {
    const { data } = this
    const n = data[this.at++]!, m = data[this.at++]!, count = data[this.at++]!
    const positions = numbers(data, this.at, 3 * n)
    const uvs = numbers(data, this.at + 3 * n, 2 * n)
    const indices = numbers(data, this.at + 5 * n, m)
    this.at += 5 * n + m
    const instances: InstanceTransform[] = []
    let p = this.at
    for (let i = 0; i < count; i++) {
      const tag = data[p++]!
      const width = Math.abs(tag)
      const position: [number, number, number] = [data[p++]!, data[p++]!, data[p++]!]
      if (tag < 0) {
        const quaternion: InstanceTransform['quaternion'] = width === 10
          ? [data[p++]!, data[p++]!, data[p++]!, data[p++]!] : undefined
        const scale: [number, number, number] = [data[p++]!, data[p++]!, data[p++]!]
        const uv = [data[p++]!, data[p++]!, data[p++]!, data[p++]!]
        instances.push(spurBelt && !quaternion ? { position, scale, data: uv } : { position, quaternion, scale, data: uv })
      } else if (width === 7 || width === 10) {
        const quaternion: [number, number, number, number] = [data[p++]!, data[p++]!, data[p++]!, data[p++]!]
        if (width === 7) instances.push({ position, quaternion })
        else instances.push({ position, quaternion, scale: [data[p++]!, data[p++]!, data[p++]!] })
      } else if (width === 6) instances.push({ position, scale: [data[p++]!, data[p++]!, data[p++]!] })
      else instances.push({ position })
    }
    this.at = p
    return { desc: { positions, uvs, indices }, instances }
  }
}

// A merge shares one mesh budget. A cut has one for the solid and one for all
// cutters so repeating a small cutter cannot allocate an unbounded transfer buffer.
export function packMeshes(parts: readonly MeshDescription[], cutting = false): Float64Array {
  let vertices = 0, indices = 0, size = +cutting + 2 * parts.length
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (cutting && i === 1) {
      vertices = 0
      indices = 0
    }
    const n = part.positions.length / 3
    vertices += n
    indices += part.indices.length
    if (vertices > MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(vertices)
    if (indices > MAX_DESCRIPTION_INDICES) throw Error('Drawing exceeds the index budget')
    size += n * 5 + part.indices.length
    if (!Number.isInteger(n) || (part.uvs.length && part.uvs.length !== n * 2)) throw Error('Invalid mesh description')
  }
  const data = new Float64Array(size)
  let at = 0
  if (cutting) data[at++] = parts.length - 1
  for (const part of parts) {
    const n = part.positions.length / 3
    data[at++] = n
    data[at++] = part.indices.length
    data.set(part.positions, at)
    data.set(part.uvs, at + 3 * n)
    data.set(part.indices, at + 5 * n)
    at += 5 * n + part.indices.length
  }
  return data
}

const pathModes = { fillet: 11, arc: 12, sweptPath: 13 }
export function buildPath(mode: keyof typeof pathModes, data: Float64Array): [number, number, number][] {
  const result = meshShape(pathModes[mode], data)
  check(result)
  const points: [number, number, number][] = []
  for (let i = 1; i < result.length; i += 3) points.push([result[i]!, result[i + 1]!, result[i + 2]!])
  return points
}

export function buildShape(mode: keyof typeof modes, data: Float64Array | number[]): MeshDescription {
  const values = data instanceof Float64Array ? data : new Float64Array(data.length)
  if (values !== data) values.set(data)
  return new MeshReader(meshShape(modes[mode], values)).read().desc
}

export function transformPositions(data: Float64Array) {
  const result = meshShape(5, data)
  check(result)
  return numbers(result, 1, result.length - 1)
}
