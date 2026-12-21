import type { MeshArrays } from './importMesh'
import { rustWeld } from './modelImportKernel'

export interface RawMesh {
  pos: Float32Array
  nrm?: Float32Array
  uv?: Float32Array
  idx?: Uint32Array
}

/** One vertex per distinct position and normal, over the triangles `g` draws (its index, if it has one). A flat
 *  face's triangles share their normal, so this joins each flat face and leaves its edges sharp. Only the vertices
 *  the triangles use are kept, so a material group of a shared vertex buffer brings just its own. */
export function weld(g: RawMesh): MeshArrays {
  return rustWeld(g.pos, g.nrm, g.uv, g.idx)
}
