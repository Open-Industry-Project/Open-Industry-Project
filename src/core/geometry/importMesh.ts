import { rustBakeMesh } from './modelImportKernel'

export interface MeshArrays {
  pos: Float32Array
  nrm: Float32Array
  uv?: Float32Array
  idx: Uint16Array | Uint32Array
}

/** Bake one indexed material group, including mirrored and non-uniform scales. */
export function bakeMesh(
  mesh: MeshArrays,
  world: readonly number[],
  start = 0,
  count = mesh.idx.length,
  flipV = false,
): { pos: Float32Array; nrm: Float32Array; uv?: Float32Array; idx: Uint32Array } {
  return rustBakeMesh(mesh.pos, mesh.nrm, mesh.uv, mesh.idx, world, start, count, flipV)
}
