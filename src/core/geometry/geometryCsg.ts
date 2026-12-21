import type { MeshDescription } from '../parts/partApi'
import { buildShape, packMeshes } from './meshKernel'

/** Subtract closed, outward-facing cutters in declaration order. */
export function subtractDescriptions(solid: MeshDescription, cutters: readonly MeshDescription[]): MeshDescription {
  return buildShape('subtract', packMeshes([solid, ...cutters], true))
}
