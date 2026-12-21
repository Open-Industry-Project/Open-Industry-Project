import type { SceneJSON } from '../../core/types'
import { prepareCoreWasm } from '../../core/wasmStore'
import type { ViewScene } from './session'
import type { RenderStats } from '../api'
import { noteGpuError } from '../gpuErrorWatch'
import { Assets } from '../scene/assets'
import { wantsWebGPU, webgpuForced } from '../viewport/preference'
import { immersiveVRSupported } from '../viewport/xrSupport'

type Backend = RenderStats['backend']

export function nativeViewport() {
  return typeof window !== 'undefined' && !!window.__oipNative
}

async function load(backend: Backend) {
  if (backend === 'Native') return (await import('./native')).NativeViewer
  const [module, response] = await (backend === 'WebGPU'
    ? Promise.all([import('../../../engine/renderer/web/oip_renderer.js'),
        fetch(new URL('../../../engine/renderer/web/oip_renderer_bg.wasm', import.meta.url))])
    : Promise.all([import('../../../engine/renderer/web/oip_webgl.js'),
        fetch(new URL('../../../engine/renderer/web/oip_webgl_bg.wasm', import.meta.url))]))
  if (!response.ok) throw Error('Could not load the renderer (' + response.status + ')')
  await module.default({ module_or_path: response })
  if (backend === 'WebGPU') module.gpu_errors(noteGpuError)
  return module.Viewer
}

const pending = new Map<Backend, ReturnType<typeof load>>()
function requestModule(backend: Backend) {
  const cached = pending.get(backend)
  if (cached) return cached
  const job = load(backend)
  pending.set(backend, job)
  return job
}

// Let the first mount observe the preload result even if it failed before
// the project opened. Only a subsequent attempt should fetch it again.
export function moduleFor(backend: 'WebGPU' | 'WebGL'): Promise<typeof import('../../../engine/renderer/web/oip_renderer.js').Viewer>
export function moduleFor(backend: Backend): ReturnType<typeof load>
export function moduleFor(backend: Backend) {
  const job = requestModule(backend)
  void job.catch(() => {
    if (pending.get(backend) === job) pending.delete(backend)
  })
  return job
}

async function preferred() {
  if (nativeViewport()) return { xr: false, gpu: false }
  const xr = !webgpuForced() && await immersiveVRSupported()
  return { xr, gpu: !xr && wantsWebGPU() && !!navigator.gpu }
}

let preference: ReturnType<typeof preferred> | undefined
export function viewportDevice() {
  return preference ??= preferred()
}

let prepared: { assets: Assets; stage?: ViewScene } | undefined
export function sceneAssets() {
  const assets = prepared ?? { assets: new Assets(nativeViewport()) }
  prepared = undefined
  return assets
}

export async function prepareBuilding(scene: SceneJSON) {
  if (!prepared) return
  const [{ ViewScene }] = await Promise.all([import('./view'), prepareCoreWasm(['drawing', 'motion'])])
  if (!prepared) return
  const stage = prepared.stage ??= new ViewScene(prepared.assets)
  stage.warehouse.sync(scene, new Set())
}

export function cancelPreparation() {
  pending.clear()
  prepared?.stage?.warehouse.dispose()
  prepared?.assets.dispose()
  prepared = undefined
}

// Start the decoder, view and the selected device module during project loading.
// The editor handles initialization errors at mount, including a missing WebGPU adapter.
export async function prepareView() {
  const scene = prepared ??= { assets: new Assets(nativeViewport()) }
  scene.assets.startDecoder()
  void import('./view').catch(() => {})
  const { gpu } = await viewportDevice()
  if (prepared === scene) await requestModule(nativeViewport() ? 'Native' : gpu ? 'WebGPU' : 'WebGL')
}
