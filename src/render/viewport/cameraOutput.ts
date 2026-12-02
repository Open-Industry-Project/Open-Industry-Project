// The last step of a colour camera's picture (cameraFeeds.ts): the scene is drawn into a linear, high-range target,
// then through the renderer's tone mapping, exposure and output colour space into the 8-bit one read back, as the
// viewport's own output pass does, so a picture looks like the view. Drawn straight into a render target, a scene
// gets neither. WebGL takes three's OutputPass (the one the viewport's composer ends with). WebGPU takes a quad whose
// material is renderOutput (cameraOutputNode.ts), registered by createWebGPURenderer like the other node materials,
// so three/webgpu stays out of the first-frame bundle.

import { WebGLRenderer, type WebGLRenderTarget } from 'three'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'
import type { WebGPURenderer } from 'three/webgpu'
import { webgpuNodeFactory } from '../renderMode'

/** Draws linear `from` into `to` through a WebGPU renderer's tone mapping and output colour space. */
export type WebGPUOutputDrawer = (renderer: WebGPURenderer, from: WebGLRenderTarget, to: WebGLRenderTarget) => void

let pass: OutputPass | null = null
let webgpuDrawer: WebGPUOutputDrawer | null = null

/** The WebGPU drawer (cameraOutputNode.ts), registered by createWebGPURenderer before the view is built. */
export function setWebGPUOutputDrawer(drawer: WebGPUOutputDrawer | null): void {
  webgpuDrawer = drawer
}

/** Draw linear `from` into `to` through the renderer's tone mapping and output colour space. Leaves `to` the target. */
export function drawOutput(renderer: WebGLRenderer | WebGPURenderer, from: WebGLRenderTarget, to: WebGLRenderTarget): void {
  if (renderer instanceof WebGLRenderer) {
    pass ??= new OutputPass()
    pass.render(renderer, to, from, 0, false)
    return
  }
  const draw = webgpuNodeFactory(webgpuDrawer, 'camera output')
  if (!draw) throw new Error('[oip] the WebGPU camera output is not registered')
  draw(renderer, from, to)
}
