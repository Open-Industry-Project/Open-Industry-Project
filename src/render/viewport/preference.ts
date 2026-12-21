import { rendererPref } from '../quality'

export function webgpuForced(): boolean {
  return typeof location !== 'undefined' && new URLSearchParams(location.search).has('webgpu')
}

/** Preserve the emergency WebGL override on devices with a known WebGPU driver problem. */
export function wantsWebGPU(): boolean {
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('nowebgpu')) return false
  return webgpuForced() || rendererPref() !== 'webgl'
}
