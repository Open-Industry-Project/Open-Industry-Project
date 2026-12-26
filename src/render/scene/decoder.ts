import init, { type Module } from 'draco3dgltf/draco_decoder_gltf_nodejs.js'
import url from 'draco3dgltf/draco_decoder_gltf.wasm?url'

let pending: Promise<Module> | undefined

function extract<T>(module: Module, count: number, read: (ptr: number, bytes: number) => boolean, result: new (buffer: ArrayBufferLike, offset: number, count: number) => { slice(): T }): T {
  if (count <= 0 || count > 32 * 1024 * 1024) throw Error('Invalid compressed mesh size')
  const bytes = count * 4
  const ptr = module._malloc(bytes)
  if (!ptr) throw Error('Cannot allocate Draco output')
  try {
    if (!read(ptr, bytes)) throw Error('Invalid compressed mesh attribute')
    return new result(module.HEAPU8.buffer, ptr, count).slice()
  } finally {
    module._free(ptr)
  }
}

export async function decodeDraco(data: Uint8Array, ids: Record<string, number>) {
  const mod = await (pending ??= init('importScripts' in globalThis || 'window' in globalThis ? { locateFile: () => url } : {}))
  const decoder = new mod.Decoder()
  const shape = new mod.Mesh()
  try {
    const status = decoder.DecodeArrayToMesh(new Int8Array(data.buffer, data.byteOffset, data.length), data.length, shape)
    if (!status.ok()) throw Error(status.error_msg())
    const indices = extract(mod, 3 * shape.num_faces(), (ptr, size) => decoder.GetTrianglesUInt32Array(shape, size, ptr), Uint32Array)
    const attributes: Record<string, Float32Array> = Object.create(null)
    // Draco scales an attribute it holds as normalized to 0..1 (or -1..1) itself when read as floats.
    const scaled = new Set<string>()
    for (const [name, id] of Object.entries(ids)) {
      const attribute = decoder.GetAttributeByUniqueId(shape, id)
      if (!attribute) throw Error('Missing Draco attribute ' + name)
      if (attribute.normalized()) scaled.add(name)
      attributes[name] = extract(mod, shape.num_points() * attribute.num_components(),
        (ptr, size) => decoder.GetAttributeDataArrayForAllPoints(shape, attribute, mod.DT_FLOAT32, size, ptr), Float32Array)
    }
    return { indices, attributes, scaled }
  } finally {
    mod.destroy(shape)
    mod.destroy(decoder)
  }
}
