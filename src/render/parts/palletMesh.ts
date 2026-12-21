// Thin adapter over Rust pallet mesh & UV atlas packer in engine/scene-mesh/src/cargo.rs.
import { PALLET_PIECES, PALLET_SIZE } from '../../core/pallet'
import { rustPalletMesh } from '../scene/sceneMeshKernel'
import type { CargoMesh } from './cargoBoxMesh'

export { PALLET_PIECES }

/** the pallet at `length` x `width` x `height` as plain arrays in metres, plus each vertex's piece index. */
export function palletMesh(length = PALLET_SIZE[0], width = PALLET_SIZE[2], height = PALLET_SIZE[1]): CargoMesh & { piece: Uint8Array } {
  return rustPalletMesh(length, width, height)
}
