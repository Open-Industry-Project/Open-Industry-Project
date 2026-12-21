// The USD worker transfers composed arrays. Keep its wire format here so neither
// the editor nor the GLB writer needs a viewer or a rendering context.
import { ImportCancelled, throwIfCancelled } from './importCancel'

type RGB = [number, number, number]
type Warning = { code: string; message: string }
type Slot = 'diffuseColor' | 'roughness' | 'metallic' | 'occlusion' | 'opacity' | 'normal' | 'emissiveColor'
export interface UsdMap {
  path: string
  channel: string
  scale: number[]
  bias: number[]
  value?: number[]
  wrapS?: string
  wrapT?: string
  uvSet?: string
  uvTranslation: [number, number]
  uvScale: [number, number]
  uvRotation: number
}
export interface ReaderMaterial {
  path: string
  color: RGB
  colorPrimvar?: string
  emissive: RGB
  opacity: number
  opacityThreshold: number
  roughness: number
  metallic: number
  maps: Partial<Record<Slot, UsdMap>>
}
export interface UsdInstance {
  path: string
  matrix: number[]
  geometry: number
  material: number
  subsets: Record<string, number>
  doubleSided: boolean
}
interface Stage {
  warnings: Warning[]
  metersPerUnit: number
  upAxis: string
  instances: UsdInstance[]
  materials: ReaderMaterial[]
}
interface Geometry {
  groups: [number, number, string?][]
  hasColors: boolean
  uvSets: string[]
}
interface Arrays {
  positions: Float32Array
  normals: Float32Array
  indices: Uint16Array | Uint32Array
  uvs: Float32Array[]
}
const stages = { layers: [0, 0.4], compose: [0.4, 0.5], geometry: [0.5, 0.8], textures: [0.8, 1] } as const
type ReaderMessage =
  | { type: 'meta'; meta: Stage }
  | { type: 'geometry'; index: number; meta: Geometry | null; arrays: Arrays | null }
  | { type: 'texture'; path: string; error: string; bitmap?: ImageBitmap }
  | { type: 'scene'; stats: { warnings: Warning[]; layers: number; missing: number } }
  | { type: 'progress'; progress: { stage: keyof typeof stages; loaded: number; total: number } }
  | { type: 'error'; message: string }
  | { type: 'done' }

const localKey = (path: string): string => path.replaceAll('\\', '/').replace(/^(?:\.?\/)+/, '')

export async function readUsd(
  files: ReadonlyMap<string, Blob>,
  root: string,
  maxTextureSize?: number,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
) {
  throwIfCancelled(signal)
  const local = new Map([...files].map(([path, file]) => [localKey(path), file]))
  if (!local.has(localKey(root))) throw new Error(`Missing USD root layer ${root}`)
  const url = 'local:///' + localKey(root).split('/').map(encodeURIComponent).join('/')
  const worker = new Worker(new URL('../../vendor/usd-reader/esm/worker.js', import.meta.url), { type: 'module' })
  const images = new Map<string, ImageBitmap>()
  const geometries = new Map<number, Geometry & Arrays>()
  const warnings: Warning[] = []
  const dispose = (): void => {
    for (const bitmap of images.values()) bitmap.close()
    images.clear()
  }
  let cancel: (() => void) | undefined
  let fraction = 0
  let layers = 0, missing = 0
  try {
    const stage = await new Promise<Stage>((resolve, reject) => {
      let meta: Stage | undefined
      cancel = () => reject(new ImportCancelled())
      signal?.addEventListener('abort', cancel, { once: true })
      worker.onerror = (e) => reject(new Error(e.message || 'Could not start the USD reader'))
      worker.onmessageerror = () => reject(new Error('Could not transfer the USD model'))
      worker.onmessage = ({ data }: MessageEvent<ReaderMessage>) => {
        switch (data.type) {
          case 'error': reject(new Error(data.message)); break
          case 'meta':
            meta = data.meta
            warnings.push(...meta.warnings)
            break
          case 'geometry':
            if (maxTextureSize !== undefined && data.meta && data.arrays) geometries.set(data.index, { ...data.meta, ...data.arrays })
            break
          case 'scene':
            layers = data.stats.layers
            missing = data.stats.missing
            warnings.push(...data.stats.warnings)
            break
          case 'texture':
            if (data.bitmap) images.set(data.path, data.bitmap)
            else warnings.push({ code: 'texture-failed', message: data.error })
            break
          case 'progress': {
            const { stage, loaded, total } = data.progress
            const [start, end] = stages[stage]
            const done = stage === 'compose' ? 0.5 : stage === 'layers' ? loaded / (total + 1) : total ? loaded / total : 1
            fraction = Math.max(fraction, start + (end - start) * done)
            onProgress?.(fraction * 0.9)
            break
          }
          case 'done':
            if (meta) resolve(meta)
            else reject(new Error('No USD stage in the model'))
        }
      }
      worker.postMessage({ url, files: local, textures: maxTextureSize === undefined ? 'none' : 'full', maxTextureSize })
    })
    return { stage, images, geometries, layers, missing, warnings, dispose }
  } catch (error) {
    dispose()
    throw error
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel)
    worker.terminate()
  }
}
