// Import a USD stage as GLB. The lazy worker composes layers in Rust and
// transfers indexed triangles, instances and material descriptions.
// Its bitmaps are already flipped for the bottom-left origin of USD UVs.
import { fromTRS, mul } from '../core/geometry/affine'
import { bakeMesh } from '../core/geometry/importMesh'
import { readUsd, type ReaderMaterial, type UsdInstance, type UsdMap } from './usdReader'
import { throwIfCancelled } from './importCancel'
import { usdToGlb, type UsdImage, type UsdMaterial, type UsdPiece, type UsdTextureRef, type UsdToGlbStats, type UsdWrap } from '../core/usdToGlb'

export type UsdDetail = 'full' | 'reduced'

export interface UsdImportOptions {
  /** 'reduced' simplifies each mesh to about a quarter of its triangles */
  detail: UsdDetail
  /** the longest side of an imported texture, in pixels */
  maxTextureSize: number
  /** one mesh per material, or (false) a node per prim, so moving parts can be split out and jointed */
  mergeByMaterial: boolean
}

export const DEFAULT_USD_OPTIONS: UsdImportOptions = { detail: 'full', maxTextureSize: 1024, mergeByMaterial: true }
export const USD_TEXTURE_SIZES = [512, 1024, 2048] as const

export const isUsdFile = (name: string): boolean => /\.(usd|usda|usdc|usdz)$/i.test(name)

/**
 * The files of a picked folder that could be its root layer: the USD files nearest the top. A model's own layers
 * (payloads, sub-layers) sit in folders below the file that pulls them in. Sorted, so the choice is stable.
 */
export function usdRootCandidates(paths: readonly string[]): string[] {
  const usd = paths.filter(isUsdFile).map((p) => p.replaceAll('\\', '/'))
  if (usd.length === 0) return []
  const depth = (p: string): number => p.split('/').length
  const top = Math.min(...usd.map(depth))
  return usd.filter((p) => depth(p) === top).sort()
}

export interface UsdImportStats extends UsdToGlbStats {
  /** meshes in the composed model, instances counted */
  parts: number
  /** triangles before 'reduced' detail */
  sourceTriangles: number
  layers: number
  /** what the reader could not show faithfully. `layer-missing` from a lone file usually means its folder is needed */
  warnings: { code: string; message: string }[]
}

/**
 * How many layers the model rooted at `root` pulls in that are not among `files`. A model is often several files,
 * and a lone root layer can be no more than an index of the others; this composes it without textures to find out
 * before anything is converted. Unreadable is 0: the conversion then says what is wrong.
 */
export async function missingUsdLayers(files: ReadonlyMap<string, Blob>, root: string): Promise<number> {
  try {
    const result = await readUsd(files, root)
    result.dispose()
    return result.missing
  } catch {
    return 0
  }
}

/**
 * Convert the USD model whose root layer is `root` (a key of `files`) to a GLB. `files` holds every file the model
 * may read, keyed by its path relative to the others (a picked folder's webkitRelativePath, or one .usdz).
 * `signal` cancels: the reader's worker is ended and the promise rejects with ImportCancelled.
 */
export async function importUsd(
  files: ReadonlyMap<string, Blob>,
  root: string,
  options: UsdImportOptions,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<{ glb: Uint8Array; stats: UsdImportStats }> {
  const loaded = await readUsd(files, root, options.maxTextureSize, onProgress, signal)
  try {
    const { stage, geometries, images, layers } = loaded
    const simplifier = options.detail === 'reduced' ? await loadSimplifier() : null
    const textures = new TextureBaker(options.maxTextureSize)
    const materials: UsdMaterial[] = []
    const materialIndex = new Map<string, number>()
    const variants = new Map<number, number>()
    const pieces: UsdPiece[] = []
    let parts = 0, sourceTriangles = 0
    const scale = stage.metersPerUnit || 1
    const rotate = stage.upAxis === 'Z' ? [Math.sin(-Math.PI / 4), 0, 0, Math.cos(-Math.PI / 4)] : undefined
    const base = fromTRS(undefined, rotate, [scale, scale, scale])
    const instances = new Map<number, UsdInstance[]>()
    for (const instance of stage.instances) {
      const list = instances.get(instance.geometry)
      if (list) list.push(instance)
      else instances.set(instance.geometry, [instance])
    }
    for (const [index, g] of geometries) {
      for (const instance of instances.get(index) ?? []) {
        throwIfCancelled(signal)
        const world = mul(base, instance.matrix)
        parts++
        for (const [start, count, subset] of g.groups) {
          if (count < 3) continue
          const id = subset !== undefined && Object.hasOwn(instance.subsets, subset) ? instance.subsets[subset]! : instance.material
          const m = stage.materials[id]!
          const colors = g.hasColors && !!m.colorPrimvar
          const variant = 4 * id + (instance.doubleSided ? 2 : 0) + (colors ? 1 : 0)
          let material = variants.get(variant)
          if (material === undefined) {
            const out = await convertMaterial(m, instance.doubleSided, colors, images, textures)
            const key = JSON.stringify({ ...out, name: '' })
            material = materialIndex.get(key)
            if (material === undefined) {
              material = materials.length
              materials.push(out)
              materialIndex.set(key, material)
            }
            variants.set(variant, material)
          }
          const maps = m.maps
          const main = [maps.diffuseColor, maps.normal, maps.roughness, maps.metallic, maps.occlusion, maps.emissiveColor, maps.opacity]
            .find((map) => map && images.has(map.path))
          const uv = g.uvs[main?.uvSet === undefined ? 0 : Math.max(0, g.uvSets.indexOf(main.uvSet))]
          const mesh = bakeMesh({ pos: g.positions, nrm: g.normals, uv, idx: g.indices }, world, start, count)
          const piece = { material, ...mesh, uv: mesh.uv ?? null }
          sourceTriangles += piece.idx.length / 3
          pieces.push({ ...(simplifier ? simplify(piece, simplifier) : piece), path: instance.path })
        }
      }
    }
    throwIfCancelled(signal)
    onProgress?.(0.95)
    const { glb, stats } = usdToGlb(pieces, materials, textures.images, { mergeByMaterial: options.mergeByMaterial })
    onProgress?.(1)
    const warnings = loaded.warnings.map(({ code, message }) => ({ code, message }))
    return { glb, stats: { ...stats, parts, sourceTriangles, layers, warnings } }
  } finally {
    loaded.dispose()
  }
}

type Simplifier = (typeof import('meshoptimizer'))['MeshoptSimplifier']

async function loadSimplifier(): Promise<Simplifier> {
  const { MeshoptSimplifier } = await import('meshoptimizer')
  await MeshoptSimplifier.ready
  return MeshoptSimplifier
}

/** Small parts are left as they are: their triangles are few and their shape is what they are made of. */
const SIMPLIFY_MIN_TRIANGLES = 200
const SIMPLIFY_RATIO = 0.25
/** the most a simplified surface may move, as a fraction of the piece's size */
const SIMPLIFY_ERROR = 0.01

/**
 * About a quarter of the piece's triangles. Vertices on an open edge stay put (LockBorder): a piece's UV seams are
 * open edges, since each side of a seam has vertices of its own, so textures don't tear.
 */
function simplify(p: UsdPiece, simplifier: Simplifier): UsdPiece {
  if (p.idx.length / 3 < SIMPLIFY_MIN_TRIANGLES) return p
  const target = Math.floor((p.idx.length * SIMPLIFY_RATIO) / 3) * 3
  const [idx] = simplifier.simplify(p.idx, p.pos, 3, target, SIMPLIFY_ERROR, ['LockBorder'])
  if (idx.length === 0 || idx.length >= p.idx.length) return p
  // keep only the vertices the simplified triangles still use
  const remap = new Int32Array(p.pos.length / 3).fill(-1)
  const used: number[] = []
  const out = new Uint32Array(idx.length)
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i]!
    if (remap[v] === -1) {
      remap[v] = used.length
      used.push(v)
    }
    out[i] = remap[v]!
  }
  const pick = (src: Float32Array | null, n: number): Float32Array | null => {
    if (!src) return null
    const dst = new Float32Array(used.length * n)
    used.forEach((v, j) => {
      for (let k = 0; k < n; k++) dst[j * n + k] = src[v * n + k]!
    })
    return dst
  }
  return { material: p.material, pos: pick(p.pos, 3)!, nrm: pick(p.nrm, 3), uv: pick(p.uv, 2), idx: out }
}

function wrap(mode?: string): UsdWrap {
  return mode === 'mirror' ? 'mirror' : mode === 'black' || mode === 'clamp' ? 'clamp' : 'repeat'
}

function refOf(map: UsdMap, image: number): UsdTextureRef {
  const ref: UsdTextureRef = { image, wrapS: wrap(map.wrapS), wrapT: wrap(map.wrapT) }
  const [sx, sy] = map.uvScale
  const [tx, ty] = map.uvTranslation
  if (sx !== 1 || sy !== 1 || tx !== 0 || ty !== 0 || map.uvRotation !== 0) {
    ref.offset = [tx, ty]
    ref.scale = [sx, sy]
    ref.rotation = map.uvRotation * Math.PI / 180
  }
  return ref
}

async function convertMaterial(
  m: ReaderMaterial,
  doubleSided: boolean,
  vertexColors: boolean,
  images: Map<string, ImageBitmap>,
  textures: TextureBaker,
): Promise<UsdMaterial> {
  const maps = m.maps
  const ready = (map?: UsdMap): UsdMap | undefined => map && images.has(map.path) ? map : undefined
  const base = ready(maps.diffuseColor), alpha = ready(maps.opacity), rough = ready(maps.roughness)
  const metal = ready(maps.metallic), ao = ready(maps.occlusion), normal = ready(maps.normal), emissive = ready(maps.emissiveColor)
  const channel = (map?: UsdMap, component = 0, colour = false): ChannelSource | null =>
    map ? { map, image: images.get(map.path)!, component, colour, normal: map === normal } : null
  const rgb = (map?: UsdMap): (ChannelSource | null)[] => [0, 1, 2].map((i) => channel(map, i, map !== normal))
  const color = maps.diffuseColor && !base ? maps.diffuseColor.value ?? [0.18, 0.18, 0.18] : vertexColors && !base ? [1, 1, 1] : m.color
  const opacity = alpha ? 1 : maps.opacity?.value?.[0] ?? m.opacity
  const translucent = !!maps.opacity || m.opacity < 1
  const out: UsdMaterial = {
    name: materialName(m.path),
    baseColor: [color[0]!, color[1]!, color[2]!, opacity],
    metallic: metal ? 1 : maps.metallic?.value?.[0] ?? m.metallic,
    roughness: rough ? 1 : maps.roughness?.value?.[0] ?? m.roughness,
    alphaMode: translucent ? (m.opacityThreshold > 0 ? 'MASK' : 'BLEND') : 'OPAQUE',
    doubleSided,
  }
  if (out.alphaMode === 'MASK') out.alphaCutoff = m.opacityThreshold
  const glow = emissive ? [1, 1, 1] : maps.emissiveColor?.value ?? m.emissive
  if (glow[0]! > 0 || glow[1]! > 0 || glow[2]! > 0) out.emissive = [glow[0]!, glow[1]!, glow[2]!]
  if (base || alpha) {
    const image = await textures.bake([...rgb(base), channel(alpha)])
    if (image !== null) out.baseColorTexture = refOf((base ?? alpha)!, image)
  }
  if (rough || metal || ao) {
    const image = await textures.bake([channel(ao), channel(rough), channel(metal), null])
    if (image !== null) {
      const ref = refOf((rough ?? metal ?? ao)!, image)
      if (rough || metal) out.metallicRoughnessTexture = ref
      if (ao) out.occlusionTexture = refOf(ao, image)
    }
  }
  if (normal) {
    const image = await textures.bake([...rgb(normal), null])
    if (image !== null) out.normalTexture = { ...refOf(normal, image), strength: 1 }
  }
  if (emissive) {
    const image = await textures.bake([...rgb(emissive), null])
    if (image !== null) out.emissiveTexture = refOf(emissive, image)
  }
  return out
}

/**
 * A material's name as the Inspector lists it: the last segment of its USD path, without the opacity class some
 * libraries put first ("opaque__paper__decals_black_a" -> "paper_decals_black_a").
 */
export function materialName(path: string): string {
  const last = path.split('/').pop() ?? ''
  const tidy = last.replace(/^(opaque|translucent|transparent|masked|cutout)__/i, '').replace(/_{2,}/g, '_').replace(/^_+|_+$/g, '')
  return tidy || last || 'material'
}

interface ChannelSource {
  map: UsdMap
  image: ImageBitmap
  component: number
  /** the image holds sRGB colour: the remap applies to linear values */
  colour?: boolean
  /** a decoded normal (-1..1) is stored as (n + 1) / 2 */
  normal?: boolean
}

const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const linearToSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

/** Bakes images glTF can read from the reader's textures, encoded at most `maxSize` on a side, each kept once. */
class TextureBaker {
  readonly images: UsdImage[] = []
  private readonly byHash = new Map<string, number>()
  private readonly pixelCache = new Map<string, Uint8ClampedArray>()

  constructor(private readonly maxSize: number) {}

  /**
   * One RGBA image from four channel sources (null: 255). Returns its index in `images`, or null when no source
   * has an image the browser can draw.
   */
  async bake(channels: (ChannelSource | null)[]): Promise<number | null> {
    const sources = channels.filter((c): c is ChannelSource => c !== null)
    if (sources.length === 0) return null
    const w0 = Math.max(...sources.map((s) => s.image.width))
    const h0 = Math.max(...sources.map((s) => s.image.height))
    const scale = Math.min(1, this.maxSize / Math.max(w0, h0))
    const w = Math.max(1, Math.round(w0 * scale))
    const h = Math.max(1, Math.round(h0 * scale))
    const out = new Uint8ClampedArray(w * h * 4).fill(255)
    for (let c = 0; c < 4; c++) {
      const src = channels[c]
      if (!src) continue
      const pixels = this.pixels(src, w, h)
      const p = src.map
      const ch = p.channel && 'rgba'.includes(p.channel) && p.channel.length === 1 ? 'rgba'.indexOf(p.channel) : -1
      // an rgb read takes this output channel's own component; a single-channel read takes that channel
      const from = ch >= 0 ? ch : src.component
      const s = p.scale[from] ?? 1
      const b = p.bias[from] ?? 0
      const identity = s === 1 && b === 0 && !src.normal
      for (let i = 0; i < w * h; i++) {
        const texel = pixels[i * 4 + from]!
        if (identity) {
          out[i * 4 + c] = texel
          continue
        }
        let v = texel / 255
        if (src.colour) v = srgbToLinear(v)
        v = v * s + b
        if (src.normal) v = (v + 1) / 2
        if (src.colour) v = linearToSrgb(Math.min(1, Math.max(0, v)))
        out[i * 4 + c] = Math.round(v * 255)
      }
    }
    const encoded = await encode(out, w, h)
    const key = `${encoded.mimeType}:${hash(encoded.bytes)}:${encoded.bytes.length}`
    let index = this.byHash.get(key)
    if (index === undefined) {
      this.images.push(encoded)
      index = this.images.length - 1
      this.byHash.set(key, index)
    }
    return index
  }

  /** The texture's pixels at w x h, as stored (no colour conversion, not premultiplied where the browser allows). */
  private pixels(tex: ChannelSource, w: number, h: number): Uint8ClampedArray {
    const key = `${tex.map.path}:${w}x${h}`
    const cached = this.pixelCache.get(key)
    if (cached) return cached
    const canvas = new OffscreenCanvas(w, h)
    const ctx = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' })
    if (!ctx) throw new Error('This browser cannot read images for conversion.')
    // an ImageBitmap from the reader's worker, or raw RGBA (a DataTexture's { data, width, height })
    ctx.drawImage(tex.image, 0, 0, w, h)
    const data = ctx.getImageData(0, 0, w, h).data
    this.pixelCache.set(key, data)
    return data
  }
}

async function encode(rgba: Uint8ClampedArray<ArrayBuffer>, w: number, h: number): Promise<UsdImage> {
  const canvas = new OffscreenCanvas(w, h)
  canvas.getContext('2d')!.putImageData(new ImageData(rgba, w, h), 0, 0)
  let blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 })
  if (blob.type !== 'image/webp') blob = await canvas.convertToBlob({ type: 'image/png' })
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type }
}

/** FNV-1a: enough to find images that encoded to the same bytes */
function hash(bytes: Uint8Array): string {
  let h = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193)
  return (h >>> 0).toString(16)
}
