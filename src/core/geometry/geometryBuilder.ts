// JavaScript parts compose the Rust mesh and path operations
// through the same GeometryBuilder interface on each host.

import type { GeometryBuilder, MeshDescription, SurfaceBuilder } from '../parts/partApi'
import { buildPath, buildShape, packMeshes, GeometryBudgetError, MAX_DESCRIPTION_INDICES, MAX_DESCRIPTION_VERTICES } from './meshKernel'
import { loftSections, sweepProfileAlongPath } from './meshDescription'
import type { Vec3 } from './meshDescription'
import { bevelBoxDescription, cylinderDescription, extrudeDescription, latheDescription, transformDescription } from './geometryShapes'
import { subtractDescriptions } from './geometryCsg'
import { readSweepRows } from '../conveyor/sweepPath'
import { MAX_SEGMENT_DEG } from '../types'

/** Default number of segments per filleted corner. */
const DEFAULT_ARC_SEG = 6

/** Build a fresh GeometryBuilder. Stateless - a new one per geometry() call keeps the op surface pure. */
export function createGeometryBuilder(): GeometryBuilder {
  return {
    sweep(profile, path, opts): MeshDescription {
      // sweepProfileAlongPath already validates the profile/station counts and enforces the vertex budget.
      return sweepProfileAlongPath(profile, path as readonly Vec3[], opts)
    },
    loft(sections, path, opts): MeshDescription {
      return loftSections(sections, path as readonly Vec3[], opts)
    },
    box(size, center): MeshDescription {
      return buildShape('box', [size[0], size[1], size[2], center[0], center[1], center[2]])
    },
    surface(): SurfaceBuilder {
      // Buffer SDK calls so even a hand-built surface crosses into Rust just once.
      const data: number[] = []
      let vertices = 0, indices = 0
      function reserve(count: number) {
        indices += count
        if (indices > MAX_DESCRIPTION_INDICES) throw Error('Drawing exceeds the index budget')
      }
      return {
        vertex(x, y, z, u = 0, v = 0): number {
          if (vertices >= MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(vertices + 1)
          data.push(5, x, y, z, u, v)
          return vertices++
        },
        triangle(a, b, c): void {
          reserve(3)
          data.push(3, a, b, c)
        },
        quad(a, b, c, d): void {
          reserve(6)
          data.push(4, a, b, c, d)
        },
        build(): MeshDescription {
          return buildShape('surface', data)
        },
      }
    },
    fillet(points, radius, arcSegments = DEFAULT_ARC_SEG) {
      if (points.length > MAX_DESCRIPTION_VERTICES) throw new GeometryBudgetError(points.length)
      const data = new Float64Array(2 + points.length * 3)
      data[0] = radius
      data[1] = arcSegments
      let at = 2
      for (const p of points) {
        data[at++] = p[0]
        data[at++] = p[1]
        data[at++] = p[2]
      }
      return buildPath('fillet', data)
    },
    arc(center, radius, start, end, segments = 8) {
      return buildPath('arc', new Float64Array([center[0], center[1], center[2], radius, start, end, segments]))
    },
    sweptPath(rows, segmentDeg = MAX_SEGMENT_DEG) {
      const parsed = readSweepRows(rows)
      if (!parsed) return []
      const data = new Float64Array(1 + parsed.length * 3)
      data[0] = segmentDeg
      let at = 1
      for (const row of parsed) {
        data[at++] = row.length
        data[at++] = row.radius
        data[at++] = row.rise
      }
      return buildPath('sweptPath', data)
    },
    merge(...parts: readonly MeshDescription[]): MeshDescription {
      return buildShape('merge', packMeshes(parts))
    },
    // the solid-shape ops (geometryShapes.ts): engineered hardware as the numbers a drawing gives
    bevelBox(size, center, bevel, square): MeshDescription {
      return bevelBoxDescription(size, center, bevel, square)
    },
    lathe(profile, opts): MeshDescription {
      return latheDescription(profile, opts)
    },
    extrude(outline, from, to, opts): MeshDescription {
      return extrudeDescription(outline, from, to, opts)
    },
    transform(desc, opts): MeshDescription {
      return transformDescription(desc, opts)
    },
    cylinder(radius, height, center, opts): MeshDescription {
      return cylinderDescription(radius, height, center, opts)
    },
    subtract(solid, ...cutters): MeshDescription {
      return subtractDescriptions(solid, cutters)
    },
  }
}
