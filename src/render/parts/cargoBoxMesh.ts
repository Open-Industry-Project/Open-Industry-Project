// Thin adapter over Rust cardboard box cargo mesh in engine/scene-mesh/src/cargo.rs.
import { rustCargoBoxMesh } from '../scene/sceneMeshKernel'

/** A 6 mm fold on the 0.4 m side. One segment per face gives two per edge. */
export const CARGO_BOX_BEVEL = 0.03

export interface CargoMesh {
  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array
  indices: Uint16Array
}

/** the box as plain arrays in box units (-1..1) */
export function cargoBoxMesh(): CargoMesh {
  return rustCargoBoxMesh()
}
