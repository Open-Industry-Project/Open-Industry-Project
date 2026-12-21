// Geometry operations produce portable descriptions shared by the renderer,
// collision builder, snapping and export. The SDK owns the public data types.
import type { MeshDescription } from '../parts/partApi'
import { buildShape, GeometryBudgetError, MAX_DESCRIPTION_VERTICES } from './meshKernel'

export type { MeshDescription } from '../parts/partApi'
export { GeometryBudgetError, MAX_DESCRIPTION_VERTICES } from './meshKernel'

/** A 3-D point on a sweep path (metres, part-local). */
export type Vec3 = readonly [number, number, number]
type Section = ReadonlyArray<readonly [number, number]>

/** Sweep a closed section along a path. Its coordinates measure up and width
 * relative to the path. The texture coordinates measure metres along the path
 * and around the section. */
export function sweepProfileAlongPath(
  profile: Section,
  path: readonly Vec3[],
  opts?: SweepOptions,
): MeshDescription {
  if (profile.length < 3) throw new Error('sweepProfileAlongPath: profile needs ≥3 points (a closed section)')
  if (path.length < 2) throw new Error('sweepProfileAlongPath: need ≥2 stations to sweep between')
  return buildLoft([profile], path, opts)
}

/** Use a section per station or interpolate between two end sections by arc
 * length. Matching point indices connect neighbours. A section can shrink to
 * a single repeated point at the tip of a cone. */
export function loftSections(
  sections: readonly Section[],
  path: readonly Vec3[],
  opts?: SweepOptions,
): MeshDescription {
  const n = path.length
  if (n < 2) throw new Error('loft: need ≥2 stations to loft between')
  if (sections.length !== n && sections.length !== 2) {
    throw new Error(`loft: give one section per path station (${n}) or two (start and end), not ${sections.length}`)
  }
  const m = sections[0]!.length
  if (m < 3) throw new Error('loft: a section needs ≥3 points (a closed section)')
  for (const s of sections) if (s.length !== m) throw new Error(`loft: every section needs the same number of points (${m}); point j of one joins point j of the next`)
  return buildLoft(sections, path, opts)
}

function buildLoft(sections: readonly Section[], path: readonly Vec3[], opts?: SweepOptions): MeshDescription {
  const n = path.length, m = sections[0]!.length
  const caps = opts?.caps === true
  // Reject oversized requests before packing. Rust counts any extra vertices
  // needed for hard edges once it has checked the section angles.
  const minimum = (n + (caps ? 2 : 0)) * m
  if (minimum > MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(minimum)
  const data = new Float64Array(5 + 3 * n + 2 * m * sections.length)
  data.set([n, m, sections.length, +caps, +(opts?.frame === 'transport')])
  let at = 5
  for (const p of path) {
    data[at++] = p[0]
    data[at++] = p[1]
    data[at++] = p[2]
  }
  for (const section of sections) for (const p of section) {
    data[at++] = p[0]
    data[at++] = p[1]
  }
  return buildShape('loft', data)
}

/** Options for {@link sweepProfileAlongPath}. */
export interface SweepOptions {
  /** close both ends with the section itself. Off by default: a belt bed is open-ended (its drum wrap is built
   *  separately) and a piece that continues into another sweep hides its end anyway. Turn it on for anything
   *  that visibly stops (a guard, a frame rail), or its end shows as a hollow tube. */
  caps?: boolean
  /** how the section is oriented along the path. 'level' (the default) keeps its width axis horizontal, so a deck
   *  or a spiral chute never banks; it cannot follow a path that runs vertical. 'transport' starts level and then
   *  carries the section along with the least possible turn: a pipe that bends up into a riser, a coil. */
  frame?: 'level' | 'transport'
}

/** Triangles of a simple polygon in the original winding. */
export function triangulatePolygon(poly: Section): [number, number, number][] {
  if (poly.length > MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(poly.length)
  const data = new Float64Array(poly.length * 2)
  let at = 0
  for (const p of poly) {
    data[at++] = p[0]
    data[at++] = p[1]
  }
  const { indices } = buildShape('triangulate', data)
  const out: [number, number, number][] = []
  for (let i = 0; i < indices.length; i += 3) out.push([indices[i]!, indices[i + 1]!, indices[i + 2]!])
  return out
}

/** The straight case of {@link sweepProfileAlongPath}: sweep the section along the +X axis at the given
 *  stations. The bed runs flat down +X (tangent `+X` → width `+Z`, up `+Y`), so a profile `[y, z]` maps
 *  to `[x, y, z]`. */
export function sweepProfileAlongX(profile: ReadonlyArray<readonly [number, number]>, xs: readonly number[]): MeshDescription {
  return sweepProfileAlongPath(
    profile,
    xs.map((x) => [x, 0, 0] as Vec3),
  )
}

/**
 * The stations for a straight, inclined or curved bed, centred on the local origin facing +X, split
 * into `segments` (≥1, ≤256) spans. Feed to {@link sweepProfileAlongPath}. The path is:
 *   - straight along +X by default;
 *   - inclined `tiltDeg`° about the origin (a climbing belt), which the manifest can't do;
 *   - or (if `arcRadius` > 0) a horizontal arc of that radius with `length` as the arc length, bowing toward
 *     −Z (the curved-conveyor convention), which the manifest can't do either. The arc overrides tilt.
 */
export function sweepBedPath(opts: { length: number; segments?: number; tiltDeg?: number; arcRadius?: number }): Vec3[] {
  const segs = Math.max(1, Math.min(256, Math.floor(opts.segments ?? 1)))
  const length = opts.length
  const out: Vec3[] = []
  const radius = opts.arcRadius ?? 0
  if (radius > 0) {
    // centre at [0, 0, −radius] so a=0 sits at the origin with a +X tangent; the bed bows toward −Z
    const total = length / radius // total sweep angle (rad)
    for (let i = 0; i <= segs; i++) {
      const a = -total / 2 + (total * i) / segs
      out.push([radius * Math.sin(a), 0, radius * (Math.cos(a) - 1)])
    }
    return out
  }
  const tilt = ((opts.tiltDeg ?? 0) * Math.PI) / 180
  const c = Math.cos(tilt)
  const s = Math.sin(tilt)
  for (let i = 0; i <= segs; i++) {
    const t = -length / 2 + (length * i) / segs
    out.push([t * c, t * s, 0])
  }
  return out
}

