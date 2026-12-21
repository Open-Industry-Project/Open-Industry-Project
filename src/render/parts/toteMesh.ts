// Thin adapter over Rust tote pieces & mesh builder in engine/scene-mesh/src/cargo.rs.
import { TOTE_SIZE } from '../../core/tote'
import type { TotePiece } from '../../core/tote'
import { rustToteMesh, rustTotePieces } from '../scene/sceneMeshKernel'
import type { CargoMesh } from './cargoBoxMesh'

/** the pieces of a tote of outer size `length` x `height` x `width`, centred on its origin */
export function totePieces(length: number, height: number, width: number): TotePiece[] {
  return rustTotePieces(length, height, width)
}

/** the tote at `length` x `height` x `width` (the default tote when omitted) as plain arrays in metres. */
export function toteMesh(length = TOTE_SIZE[0], height = TOTE_SIZE[1], width = TOTE_SIZE[2]): CargoMesh {
  return rustToteMesh(length, height, width)
}
