// A USD model, read and composed (editor/usdImport.ts) -> a GLB the existing model import takes.
//
// USD composes a model from many layers (references, payloads, variants, overrides), which the USD reader resolves.
// What reaches this file is the composed result as triangles with their world transforms already applied, plus
// materials and their encoded images. Everything after that is here, in core, because it is pure arithmetic over
// typed arrays and both surfaces need the same answer. GLB stays the one format the rest of the app reads: nothing
// downstream of this function knows the model was ever USD.
//
// By default pieces that share a material are merged into one mesh. A model built from many parts with few materials (a
// roller conveyor: 29 parts, 8 materials) then draws in a handful of calls instead of one per part. With
// `mergeByMaterial` off the model keeps its USD prim tree instead: a node per prim on the way to each mesh, named by
// the prim, so the parts of a machine can be split out and given joints the way a STEP import's solids can.

import { rustUsdMerge } from './geometry/modelImportKernel'
import { ARRAY_BUFFER, bytesOf, ELEMENT_ARRAY_BUFFER, FLOAT, GlbBin, packGlb, UNSIGNED_INT, UNSIGNED_SHORT } from './glbPack'

/** One triangulated piece in glTF's frame: metres, +Y up, its world transform applied, UV origin at the top left. */
export interface UsdPiece {
  /** index into the materials list */
  material: number
  pos: Float32Array
  nrm: Float32Array | null
  uv: Float32Array | null
  idx: Uint32Array
  /** the USD prim path of the mesh it came from (`/Machine/Arm/Geom`); used only with `mergeByMaterial` off */
  path?: string
}

export interface UsdToGlbOptions {
  /** one mesh per material (the default), or one node per prim, keeping the model's prim tree */
  mergeByMaterial?: boolean
}

/** An encoded image: PNG, JPEG or WebP bytes. */
export interface UsdImage {
  bytes: Uint8Array
  mimeType: string
}

export type UsdWrap = 'repeat' | 'clamp' | 'mirror'

export interface UsdTextureRef {
  /** index into the images list */
  image: number
  /** glTF's KHR_texture_transform: uv' = offset + rotate(rotation) * (scale * uv), rotation in radians */
  offset?: [number, number]
  scale?: [number, number]
  rotation?: number
  wrapS?: UsdWrap
  wrapT?: UsdWrap
}

export interface UsdMaterial {
  name: string
  /** linear RGBA */
  baseColor: [number, number, number, number]
  metallic: number
  roughness: number
  /** linear RGB */
  emissive?: [number, number, number]
  alphaMode: 'OPAQUE' | 'MASK' | 'BLEND'
  alphaCutoff?: number
  doubleSided: boolean
  baseColorTexture?: UsdTextureRef
  /** roughness in G, metalness in B, as glTF reads it */
  metallicRoughnessTexture?: UsdTextureRef
  /** occlusion in R; often the same image as metallicRoughnessTexture */
  occlusionTexture?: UsdTextureRef
  normalTexture?: UsdTextureRef & { strength?: number }
  emissiveTexture?: UsdTextureRef
}

const WRAP_GL: Record<UsdWrap, number> = { repeat: 10497, clamp: 33071, mirror: 33648 }

export interface UsdToGlbStats {
  /** meshes written: one per material used, or one per mesh prim with `mergeByMaterial` off */
  meshes: number
  triangles: number
  /** the model's size in metres (x, y, z) */
  size: [number, number, number]
  images: number
}

/**
 * Write `pieces` as a GLB: merged by material (or as the prim tree, `mergeByMaterial: false`), centred on the origin
 * in X and Z with the base on Y = 0 (so it sits on the node's origin the way a catalog part does), with only the
 * materials and images the pieces use.
 */
export function usdToGlb(
  pieces: readonly UsdPiece[],
  materials: readonly UsdMaterial[],
  images: readonly UsdImage[],
  options: UsdToGlbOptions = {},
): { glb: Uint8Array; stats: UsdToGlbStats } {
  const kept = pieces.filter((p) => p.idx.length >= 3 && p.pos.length >= 9)
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  for (const p of kept)
    for (let i = 0; i < p.pos.length; i += 3)
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k]!, p.pos[i + k]!)
        hi[k] = Math.max(hi[k]!, p.pos[i + k]!)
      }
  const shift: [number, number, number] = kept.length ? [-(lo[0]! + hi[0]!) / 2, -lo[1]!, -(lo[2]! + hi[2]!) / 2] : [0, 0, 0]

  const bin = new GlbBin()
  const accessors: object[] = []
  const gltfMaterials: object[] = []
  const meshes: object[] = []
  const nodes: object[] = []
  const imageIndex = new Map<number, number>()
  const gltfImages: object[] = []
  const textureIndex = new Map<string, number>()
  const textures: object[] = []
  const samplerIndex = new Map<string, number>()
  const samplers: object[] = []
  let webp = false
  let transform = false
  const textureInfo = (ref: UsdTextureRef | undefined): Record<string, unknown> | null => {
    if (!ref || !images[ref.image]) return null
    let source = imageIndex.get(ref.image)
    if (source === undefined) {
      const img = images[ref.image]!
      gltfImages.push({ bufferView: bin.push(img.bytes), mimeType: img.mimeType })
      source = gltfImages.length - 1
      imageIndex.set(ref.image, source)
    }
    // glTF's default sampler repeats both ways, so only another wrap needs one
    const wrapS = ref.wrapS ?? 'repeat'
    const wrapT = ref.wrapT ?? 'repeat'
    let sampler: number | undefined
    if (wrapS !== 'repeat' || wrapT !== 'repeat') {
      const key = `${wrapS},${wrapT}`
      sampler = samplerIndex.get(key)
      if (sampler === undefined) {
        samplers.push({ wrapS: WRAP_GL[wrapS], wrapT: WRAP_GL[wrapT] })
        sampler = samplers.length - 1
        samplerIndex.set(key, sampler)
      }
    }
    const texKey = `${source},${sampler ?? ''}`
    let tex = textureIndex.get(texKey)
    if (tex === undefined) {
      const img = images[ref.image]!
      const withSampler = sampler === undefined ? {} : { sampler }
      // WebP is an extension in glTF 2.0; three's GLTFLoader reads it built in
      if (img.mimeType === 'image/webp') {
        webp = true
        textures.push({ ...withSampler, extensions: { EXT_texture_webp: { source } } })
      } else textures.push({ ...withSampler, source })
      tex = textures.length - 1
      textureIndex.set(texKey, tex)
    }
    const info: Record<string, unknown> = { index: tex }
    const offset = ref.offset ?? [0, 0]
    const scale = ref.scale ?? [1, 1]
    const rotation = ref.rotation ?? 0
    if (offset[0] !== 0 || offset[1] !== 0 || scale[0] !== 1 || scale[1] !== 1 || rotation !== 0) {
      transform = true
      info.extensions = { KHR_texture_transform: { offset, scale, rotation } }
    }
    return info
  }

  let triangles = 0
  /** one primitive of `list`'s pieces merged, all in material `material` (a glTF material index) */
  const primitiveOf = (list: readonly UsdPiece[], material: number): object => {
    const merged = rustUsdMerge(list, shift)
    const verts = merged.pos.length / 3
    triangles += merged.idx.length / 3
    const attributes: Record<string, number> = { POSITION: accessors.length }
    accessors.push({ bufferView: bin.push(bytesOf(merged.pos), ARRAY_BUFFER), componentType: FLOAT, count: verts, type: 'VEC3', min: merged.min, max: merged.max })
    if (merged.nrm) {
      attributes.NORMAL = accessors.length
      accessors.push({ bufferView: bin.push(bytesOf(merged.nrm), ARRAY_BUFFER), componentType: FLOAT, count: verts, type: 'VEC3' })
    }
    if (merged.uv) {
      attributes.TEXCOORD_0 = accessors.length
      accessors.push({ bufferView: bin.push(bytesOf(merged.uv), ARRAY_BUFFER), componentType: FLOAT, count: verts, type: 'VEC2' })
    }
    // 16-bit indices when they fit
    const small = verts <= 0xffff
    const outIdx = small ? Uint16Array.from(merged.idx) : merged.idx
    const indicesAccessor = accessors.length
    accessors.push({ bufferView: bin.push(bytesOf(outIdx), ELEMENT_ARRAY_BUFFER), componentType: small ? UNSIGNED_SHORT : UNSIGNED_INT, count: merged.idx.length, type: 'SCALAR' })
    return { attributes, indices: indicesAccessor, material }
  }

  // node names are what a mesh link carves by (keepNode, hideNodes), and material names what its `materials` remap
  // reads, so a repeated name is numbered
  const usedNames = new Set<string>()
  const materialIndexOf = new Map<number, number>()
  /** the glTF material for `matIndex`, written once */
  const materialOf = (matIndex: number): number => {
    const known = materialIndexOf.get(matIndex)
    if (known !== undefined) return known
    const m = materials[matIndex] ?? DEFAULT_MATERIAL
    const pbr: Record<string, unknown> = { baseColorFactor: m.baseColor, metallicFactor: m.metallic, roughnessFactor: m.roughness }
    const base = textureInfo(m.baseColorTexture)
    if (base) pbr.baseColorTexture = base
    const mr = textureInfo(m.metallicRoughnessTexture)
    if (mr) pbr.metallicRoughnessTexture = mr
    const material: Record<string, unknown> = { name: m.name, pbrMetallicRoughness: pbr }
    const normal = textureInfo(m.normalTexture)
    if (normal) material.normalTexture = m.normalTexture?.strength !== undefined && m.normalTexture.strength !== 1 ? { ...normal, scale: m.normalTexture.strength } : normal
    const occlusion = textureInfo(m.occlusionTexture)
    if (occlusion) material.occlusionTexture = occlusion
    if (m.emissive && m.emissive.some((c) => c > 0)) material.emissiveFactor = m.emissive
    const emissive = textureInfo(m.emissiveTexture)
    if (emissive) material.emissiveTexture = emissive
    if (m.alphaMode !== 'OPAQUE') material.alphaMode = m.alphaMode
    if (m.alphaMode === 'MASK' && m.alphaCutoff !== undefined) material.alphaCutoff = m.alphaCutoff
    if (m.doubleSided) material.doubleSided = true
    material.name = uniqueName(m.name, usedNames)
    gltfMaterials.push(material)
    materialIndexOf.set(matIndex, gltfMaterials.length - 1)
    return gltfMaterials.length - 1
  }

  const roots: number[] = []
  if (options.mergeByMaterial ?? true) {
    const byMaterial = groupBy(kept, (p) => p.material)
    for (const [matIndex, list] of byMaterial) {
      // geometry before the material's images, the order the buffer has always had
      const primitive = primitiveOf(list, -1) as { material: number }
      const material = materialOf(matIndex)
      primitive.material = material
      // a merged mesh and its node take the material's name
      const name = (gltfMaterials[material] as { name: string }).name
      meshes.push({ name, primitives: [primitive] })
      nodes.push({ name, mesh: meshes.length - 1 })
      roots.push(nodes.length - 1)
    }
  } else {
    // a node per prim on the way to each mesh, with no transform: the pieces are already in the model's frame, so
    // carving a node out (keepNode) keeps it where it was drawn
    const nodeNames = new Set<string>()
    const nodeAt = new Map<string, number>()
    const children = new Map<number, number[]>()
    const nodeFor = (path: string): number => {
      const known = nodeAt.get(path)
      if (known !== undefined) return known
      const cut = path.lastIndexOf('/')
      const parent = cut > 0 ? nodeFor(path.slice(0, cut)) : -1
      nodes.push({ name: uniqueName(path.slice(cut + 1) || 'model', nodeNames) })
      const index = nodes.length - 1
      nodeAt.set(path, index)
      if (parent < 0) roots.push(index)
      else children.set(parent, [...(children.get(parent) ?? []), index])
      return index
    }
    for (const [path, list] of groupBy(kept, (p) => primPath(p.path))) {
      const node = nodeFor(path)
      const name = (nodes[node] as { name: string }).name
      const primitives = [...groupBy(list, (p) => p.material)].map(([matIndex, ofMaterial]) => primitiveOf(ofMaterial, materialOf(matIndex)))
      meshes.push({ name, primitives })
      ;(nodes[node] as { mesh?: number }).mesh = meshes.length - 1
    }
    for (const [parent, list] of children) (nodes[parent] as { children?: number[] }).children = list
  }

  const extensionsUsed = [...(webp ? ['EXT_texture_webp'] : []), ...(transform ? ['KHR_texture_transform'] : [])]
  const gltf = {
    asset: { version: '2.0', generator: 'oip-web USD import' },
    ...(extensionsUsed.length ? { extensionsUsed } : {}),
    // a viewer that can't read WebP can't show the model at all, so the extension is required, not optional
    ...(webp ? { extensionsRequired: ['EXT_texture_webp'] } : {}),
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes,
    meshes,
    materials: gltfMaterials,
    ...(textures.length ? { textures, images: gltfImages } : {}),
    ...(samplers.length ? { samplers } : {}),
    accessors,
  }
  const size: [number, number, number] = kept.length ? [hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!] : [0, 0, 0]
  return { glb: packGlb(gltf, bin), stats: { meshes: meshes.length, triangles, size, images: gltfImages.length } }
}

/** `items` grouped by `key`, in the order each key first appears */
function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>()
  for (const item of items) {
    const k = key(item)
    const list = out.get(k)
    if (list) list.push(item)
    else out.set(k, [item])
  }
  return out
}

/** a piece's prim path, normalised: no trailing slash, '/model' when it has none */
function primPath(path: string | undefined): string {
  const p = (path ?? '').replace(/\/+$/, '')
  return p.startsWith('/') ? p : `/${p || 'model'}`
}

/** `name`, or `name_2`, `name_3`... when it is taken */
function uniqueName(name: string, used: Set<string>): string {
  let out = name
  for (let n = 2; used.has(out); n++) out = `${name}_${n}`
  used.add(out)
  return out
}

const DEFAULT_MATERIAL: UsdMaterial = { name: 'material', baseColor: [0.8, 0.8, 0.8, 1], metallic: 0, roughness: 0.6, alphaMode: 'OPAQUE', doubleSided: false }
