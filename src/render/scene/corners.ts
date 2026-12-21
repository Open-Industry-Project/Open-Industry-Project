import type { Mesh } from './mesh'
import { rustTrimmedEnds } from './sceneMeshKernel'

/**
 * A wall module carries half a column at each end (web on the cell edge, flanges reaching into the cell), so two
 * modules butted end to end make one column. At a building corner the two runs meet at right angles instead, and
 * each would bring its own half: two channels back to back with a gap between them, each with its own base and
 * brace plates. The corner needs one column, so one of the two runs leaves its corner half out.
 *
 * Bits of a placement's trim mask: which end of the module (in its own frame, run along +X over one cell) to leave
 * out. Both bits = a run one cell long, cornered at both ends.
 */
export const TRIM_START = 1
export const TRIM_END = 2

/**
 * The module's geometry with its end pieces left out, per trim mask (index 1..3; 0 is the geometry itself), or null
 * when it has none - a module whose geometry has no end pieces needs no variant. The variants share the source's
 * attributes and differ only in their index, so each adds an index buffer, not a copy of the mesh.
 *
 * `local` maps the geometry into the module's frame, where the cell runs over [x0, x1].
 */
export function trimmedEnds(geometry: Mesh, local: readonly number[], x0: number, x1: number): Mesh[] | null {
  const variants = rustTrimmedEnds(geometry.vertices, geometry.indices, local, x0, x1)
  if (!variants) return null
  return [
    geometry,
    ...variants.map(indices => indices.length === geometry.indices.length ? geometry : { ...geometry, indices }),
  ]
}
