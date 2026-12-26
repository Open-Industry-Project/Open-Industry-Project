import { drawnNodes, nodeMatrix, parseGlb } from '../../core/glbBox'
import type { Vec3 } from '../../core/rig/rigPose'
import { mesh } from './mesh'
import type { Model, Primitive } from './model'
import { rustExpandTopology, rustGlbAccessorF32, rustGlbAccessorU32 } from './sceneMeshKernel'

interface CompressedView {
  buffer: number
  byteOffset?: number
  byteStride: number
  byteLength: number
  count: number
  mode: string
  filter?: string
}
interface View {
  buffer: number
  byteOffset?: number
  byteLength: number
  byteStride?: number
  extensions?: { EXT_meshopt_compression?: CompressedView; KHR_meshopt_compression?: CompressedView }
}

interface Span { bufferView: number; byteOffset?: number }
interface Accessor {
  bufferView?: number
  byteOffset?: number
  count: number
  type: string
  componentType: number
  normalized?: boolean
  sparse?: { count: number; indices: Span & { componentType: number }; values: Span }
}
interface Texture {
  index: number
  texCoord?: number
  extensions?: { KHR_texture_transform?: { scale?: number[]; rotation?: number; offset?: number[]; texCoord?: number } }
}
interface Material {
  name?: string
  pbrMetallicRoughness?: {
    baseColorFactor?: number[]
    baseColorTexture?: Texture
    metallicFactor?: number
    metallicRoughnessTexture?: Texture
    roughnessFactor?: number
  }
  alphaMode?: string
  normalTexture?: Texture
  emissiveTexture?: Texture
  doubleSided?: boolean
  emissiveFactor?: Vec3
  extensions?: { KHR_materials_unlit?: object; KHR_materials_transmission?: { transmissionFactor: number } }
}
interface Element {
  mode?: number
  indices?: number
  attributes: Record<string, number>
  material?: number
  extensions?: { KHR_draco_mesh_compression?: { bufferView: number; attributes: Record<string, number> } }
}
interface Document {
  asset: { version: string }
  scene?: number
  scenes: { nodes?: number[] }[]
  nodes?: { mesh?: number; name?: string; children?: number[] }[]
  meshes?: { primitives: Element[] }[]
  materials?: Material[]
  images?: { bufferView?: number; mimeType?: string; uri?: string }[]
  textures?: { source?: number; extensions?: { EXT_texture_webp?: { source: number } } }[]
  bufferViews?: View[]
  accessors?: Accessor[]
}

const components: Readonly<Record<string, number>> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }
const width: Readonly<Record<number, number>> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }

function normalize(values: Float32Array, a: Accessor) {
  if (!a.normalized || a.componentType === 5126) return values
  const signed = a.componentType === 5120 || a.componentType === 5122
  const max = 2 ** (8 * width[a.componentType]! - Number(signed)) - 1
  for (let i = 0; i < values.length; i++) values[i] = Math.max(-1, values[i]! / max)
  return values
}

function accessorF32(doc: Document, buffers: Uint8Array[], id: number, texture?: Texture): Float32Array {
  const a = doc.accessors?.[id]
  if (!a) throw Error('Missing glTF accessor')
  const channels = components[a.type], bytes = width[a.componentType]
  if (!channels || !bytes || !Number.isSafeInteger(a.count) || a.count < 1 || a.count * channels > 32 * 1024 * 1024) throw Error('Invalid glTF accessor layout')
  const tr = texture?.extensions?.KHR_texture_transform
  return rustGlbAccessorF32({
    base: a.bufferView !== undefined ? buffers[a.bufferView] : undefined,
    baseOffset: a.byteOffset ?? 0,
    baseStride: a.bufferView !== undefined ? (doc.bufferViews![a.bufferView]!.byteStride ?? 0) : 0,
    count: a.count,
    channels,
    componentType: a.componentType,
    normalized: !!a.normalized,
    sparseIndices: a.sparse ? buffers[a.sparse.indices.bufferView] : undefined,
    sparseIdxOffset: a.sparse?.indices.byteOffset ?? 0,
    sparseIdxType: a.sparse?.indices.componentType ?? 0,
    sparseValues: a.sparse ? buffers[a.sparse.values.bufferView] : undefined,
    sparseValOffset: a.sparse?.values.byteOffset ?? 0,
    sparseValStride: a.sparse ? (doc.bufferViews![a.sparse.values.bufferView]!.byteStride ?? 0) : 0,
    sparseCount: a.sparse?.count ?? 0,
    uvTransform: tr ? [tr.scale?.[0] ?? 1, tr.scale?.[1] ?? 1, tr.rotation ?? 0, tr.offset?.[0] ?? 0, tr.offset?.[1] ?? 0] : undefined,
  })
}

function accessorU32(doc: Document, buffers: Uint8Array[], id: number, mode: number): Uint32Array {
  const a = doc.accessors?.[id]
  if (!a) throw Error('Missing glTF accessor')
  const channels = components[a.type], bytes = width[a.componentType]
  if (channels !== 1 || !bytes || !Number.isSafeInteger(a.count) || a.count < 1 || a.count > 32 * 1024 * 1024) throw Error('Invalid glTF accessor layout')
  return rustGlbAccessorU32({
    base: a.bufferView !== undefined ? buffers[a.bufferView] : undefined,
    baseOffset: a.byteOffset ?? 0,
    baseStride: a.bufferView !== undefined ? (doc.bufferViews![a.bufferView]!.byteStride ?? 0) : 0,
    count: a.count,
    componentType: a.componentType,
    sparseIndices: a.sparse ? buffers[a.sparse.indices.bufferView] : undefined,
    sparseIdxOffset: a.sparse?.indices.byteOffset ?? 0,
    sparseIdxType: a.sparse?.indices.componentType ?? 0,
    sparseValues: a.sparse ? buffers[a.sparse.values.bufferView] : undefined,
    sparseValOffset: a.sparse?.values.byteOffset ?? 0,
    sparseValStride: a.sparse ? (doc.bufferViews![a.sparse.values.bufferView]!.byteStride ?? 0) : 0,
    sparseCount: a.sparse?.count ?? 0,
    mode,
  })
}

function range(bytes: Uint8Array, v: View | CompressedView) {
  const offset = v.byteOffset ?? 0, end = offset + v.byteLength
  if (v.buffer !== 0 || !Number.isSafeInteger(end) || offset < 0 || v.byteLength < 0 || end > bytes.length) throw Error('Invalid GLB buffer range')
  return bytes.subarray(offset, end)
}

async function buffersOf(doc: Document, bytes: Uint8Array) {
  const buffers: Uint8Array[] = []
  let expanded = 0
  for (const v of doc.bufferViews ?? []) {
    const ext = v.extensions?.EXT_meshopt_compression ?? v.extensions?.KHR_meshopt_compression
    if (!ext) buffers.push(range(bytes, v))
    else {
      expanded += v.byteLength
      if (expanded > 256 * 1024 * 1024 || v.byteLength !== ext.count * ext.byteStride) throw Error('Invalid meshopt output size')
      const { MeshoptDecoder } = await import('meshoptimizer/decoder')
      await MeshoptDecoder.ready
      const output = new Uint8Array(v.byteLength)
      MeshoptDecoder.decodeGltfBuffer(output, ext.count, ext.byteStride, range(bytes, ext), ext.mode, ext.filter)
      buffers.push(output)
    }
  }
  return buffers
}

function uvTransform(values: Float32Array | Uint32Array | undefined, texture?: Texture) {
  const tr = texture?.extensions?.KHR_texture_transform
  if (!values || !tr) return values
  const cos = Math.cos(tr.rotation ?? 0), sin = Math.sin(tr.rotation ?? 0)
  const result = new Float32Array(values.length)
  for (let i = 0; i < values.length; i += 2) {
    const u = values[i]! * (tr.scale?.[0] ?? 1), v = values[i + 1]! * (tr.scale?.[1] ?? 1)
    result[i] = cos * u - sin * v + (tr.offset?.[0] ?? 0)
    result[i + 1] = sin * u + cos * v + (tr.offset?.[1] ?? 0)
  }
  return result
}

async function primitive(doc: Document, buffers: Uint8Array[], p: Element): Promise<Primitive> {
  const { attributes, material } = p
  const draco = p.extensions?.KHR_draco_mesh_compression
  const decoded = draco && await (await import('./decoder')).decodeDraco(buffers[draco.bufferView]!, draco.attributes)
  const value = (key: string, texture?: Texture) => {
    const id = attributes[key]
    if (id === undefined) return
    const array = decoded?.attributes[key]
    // scaling a second time would take a color's alpha to nearly 0, which hides the mesh
    if (array) return uvTransform(decoded.scaled.has(key) ? array : normalize(array, doc.accessors![id]!), texture)
    return accessorF32(doc, buffers, id, texture)
  }
  const positions = value('POSITION')
  if (!positions) throw Error('Missing glTF positions')
  const colors = value('COLOR_0')
  const mode = p.mode ?? 4
  if (mode !== 4 && mode !== 5 && mode !== 6) throw Error('Expected triangular glTF mesh')
  let indices: Uint32Array | undefined
  if (decoded?.indices) {
    indices = mode === 4 ? decoded.indices : rustExpandTopology(decoded.indices, mode)
  } else if (p.indices != null) {
    indices = accessorU32(doc, buffers, p.indices, mode)
  } else if (mode === 5 || mode === 6) {
    indices = rustExpandTopology(Uint32Array.from({ length: positions.length / 3 }, (_, i) => i), mode)
  }
  const mat: Material = material === undefined ? {} : doc.materials![material]!
  const pbr = mat.pbrMetallicRoughness
  const factor = pbr?.baseColorFactor ?? [1, 1, 1, 1]
  const tint = pbr?.baseColorTexture
  const uv = tint?.extensions?.KHR_texture_transform?.texCoord ?? tint?.texCoord ?? 0
  const image = (texture?: Texture) => {
    if (!texture) return
    const tx = doc.textures?.[texture.index]
    return tx?.extensions?.EXT_texture_webp?.source ?? tx?.source
  }
  const transmission = mat.extensions?.KHR_materials_transmission?.transmissionFactor ?? 0
  return {
    mesh: mesh({
      positions, indices, colors, normals: value('NORMAL'),
      uvs: value('TEXCOORD_' + uv, tint), lightUvs: value('TEXCOORD_1'),
    }),
    material: {
      name: mat.name ?? '',
      color: [factor[0]!, factor[1]!, factor[2]!],
      alpha: transmission > 0 ? Math.max(0.15, Math.min(factor[3] ?? 1, 1 - 0.75 * transmission)) : (factor[3] ?? 1),
      doubleSided: !!mat.doubleSided,
      unlit: !!mat.extensions?.KHR_materials_unlit,
      blend: mat.alphaMode === 'BLEND' || transmission > 0,
      roughness: pbr?.roughnessFactor ?? 1, metalness: pbr?.metallicFactor ?? 1,
      image: image(tint), normal: image(mat.normalTexture), emissive: mat.emissiveFactor,
      orm: image(pbr?.metallicRoughnessTexture), emission: image(mat.emissiveTexture),
    },
    tint: !!colors,
  }
}

/** Decode only self-contained assets. Model bytes never authorize a network request. */
export async function decodeGlb(file: Uint8Array): Promise<Model> {
  const doc: Document = parseGlb(file).json
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  const bin = 20 + view.getUint32(12, true)
  if (doc.asset.version !== '2.0' || view.getUint32(4, true) !== 2 || view.getUint32(bin + 4, true) !== 0x004e4942) throw Error('Expected a binary glTF 2.0 asset')
  const buffers = await buffersOf(doc, file.subarray(bin + 8, bin + 8 + view.getUint32(bin, true)))
  const meshes: Primitive[][] = []
  for (const group of doc.meshes ?? []) {
    const primitives: Primitive[] = []
    for (const p of group.primitives) primitives.push(await primitive(doc, buffers, p))
    meshes.push(primitives)
  }
  const images = (doc.images ?? []).map(image => {
    if (image.bufferView != null) return { mime: image.mimeType ?? 'image/png', bytes: buffers[image.bufferView]!.slice() }
    const match = /^data:(image\/[a-z0-9+-]+);base64,(.+)$/i.exec(image.uri ?? '')
    if (!match) throw Error('glTF textures must be embedded')
    return { mime: match[1]!, bytes: Uint8Array.from(atob(match[2]!), c => c.charCodeAt(0)) }
  })
  const roots = doc.scenes[doc.scene ?? 0]!.nodes ?? []
  const nodes = (drawnNodes(doc) as NonNullable<Document['nodes']>).map(n => ({
    name: n.name ?? '', matrix: nodeMatrix(n), children: n.children ?? [], mesh: n.mesh,
  }))
  const visited = new Set<number>()
  const visit = (i: number, depth: number) => {
    const n = nodes[i]
    if (visited.has(i) || depth > 512 || !n || !n.matrix.every(Number.isFinite) || (n.mesh != null && !meshes[n.mesh])) throw Error('Invalid glTF node tree')
    visited.add(i)
    for (const child of n.children) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, 0)
  // Referenced rig nodes may also be outside the default glTF scene.
  if (visited.size !== nodes.length) {
    const children = new Set(nodes.flatMap(node => node.children))
    for (const i of nodes.keys()) if (!visited.has(i) && !children.has(i)) visit(i, 0)
  }
  if (visited.size !== nodes.length) throw Error('Cyclic glTF node tree')
  return { roots, nodes, meshes, images }
}
