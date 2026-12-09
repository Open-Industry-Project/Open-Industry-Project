// The WebGPU half of a colour camera's output step (cameraOutput.ts): a quad whose material is renderOutput, with the
// renderer's tone mapping and output colour space. Loaded by createWebGPURenderer with the other node materials, so
// the WebGL bundle never carries three/webgpu or three/tsl.

import type { ToneMapping, WebGLRenderTarget } from 'three'
import { NodeMaterial, QuadMesh, type WebGPURenderer } from 'three/webgpu'
import { renderOutput, texture } from 'three/tsl'
import type { WebGPUOutputDrawer } from './cameraOutput'

/** A drawer that keeps one quad, rebuilt when the renderer's tone mapping or output colour space changes. */
export function createWebGPUOutputDrawer(): WebGPUOutputDrawer {
  let quad: { mesh: QuadMesh; material: NodeMaterial; source: ReturnType<typeof texture>; toneMapping: ToneMapping; colorSpace: string } | null = null
  return (renderer: WebGPURenderer, from: WebGLRenderTarget, to: WebGLRenderTarget) => {
    // named, not left to the node: drawing into a render target, its defaults are no tone mapping and no colour space
    const { toneMapping, outputColorSpace: colorSpace } = renderer
    if (!quad || quad.toneMapping !== toneMapping || quad.colorSpace !== colorSpace) {
      quad?.material.dispose()
      const source = texture(from.texture)
      const material = new NodeMaterial()
      material.fragmentNode = renderOutput(source, toneMapping, colorSpace)
      quad = { mesh: new QuadMesh(material), material, source, toneMapping, colorSpace }
    }
    quad.source.value = from.texture
    renderer.setRenderTarget(to)
    quad.mesh.render(renderer)
  }
}
