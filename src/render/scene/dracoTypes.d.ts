declare module 'draco3dgltf/draco_decoder_gltf_nodejs.js' {
  interface DracoMesh {
    num_points(): number
    num_faces(): number
  }
  interface Attribute { num_components(): number; normalized(): boolean }
  interface DracoDecoder {
    DecodeArrayToMesh(bytes: Int8Array, length: number, target: DracoMesh): { ok(): boolean; error_msg(): string }
    GetAttributeByUniqueId(mesh: DracoMesh, id: number): Attribute | null
    GetAttributeDataArrayForAllPoints(mesh: DracoMesh, a: Attribute, type: number, size: number, ptr: number): boolean
    GetTrianglesUInt32Array(mesh: DracoMesh, size: number, ptr: number): boolean
  }
  export interface Module {
    Decoder: new () => DracoDecoder
    Mesh: new () => DracoMesh
    DT_FLOAT32: number
    HEAPU8: Uint8Array
    _malloc(size: number): number
    _free(ptr: number): void
    destroy(owned: DracoDecoder | DracoMesh): void
  }
  export default function init(config: { locateFile?(file: string): string }): Promise<Module>
}

declare module 'draco3dgltf/draco_decoder_gltf.wasm?url' {
  const url: string
  export default url
}
