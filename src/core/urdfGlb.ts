// The GLB of an imported URDF robot: one node per link, packed in Rust (engine/model-import/src/glb_pack.rs).

import { rustLinkMeshesToGlb } from './geometry/modelImportKernel'

/** Triangles in a link's frame (metres), with the colour they are drawn in. */
export interface LinkPiece {
  /** linear RGBA; with an image, the tint over it */
  color: [number, number, number, number]
  pos: Float32Array
  nrm: Float32Array | null
  idx: Uint32Array
  /** texture coordinates, glTF's way up (v = 0 at the image's top), with `image` */
  uv?: Float32Array | null
  /** index into the images linkMeshesToGlb is given: what this piece is painted with */
  image?: number
}

/** An encoded image a piece is painted with: PNG, JPEG or WebP bytes. */
export interface LinkImage {
  bytes: Uint8Array
  mimeType: string
}

export interface LinkMeshes {
  /** the GLB node name: the rig link's name */
  name: string
  pieces: LinkPiece[]
}

/** Write `links` as a GLB, a node per link that has triangles, with the `images` its textured pieces name. */
export function linkMeshesToGlb(links: readonly LinkMeshes[], images: readonly LinkImage[] = []): { glb: Uint8Array; triangles: number } {
  return rustLinkMeshesToGlb(links, images)
}
