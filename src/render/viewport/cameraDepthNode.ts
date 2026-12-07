// The WebGPU half of a depth camera's material (cameraDepth.ts): the distance along the view axis in whole
// millimetres, packed big-endian into red, green and blue. Loaded by createWebGPURenderer with the other node
// materials, so the WebGL bundle never carries three/webgpu or three/tsl.

import { DoubleSide, NoBlending, type Material } from 'three'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { floor, positionView, vec4 } from 'three/tsl'

/** A new WebGPU depth camera material. */
export function createDepthNodeMaterial(): Material {
  const m = new MeshBasicNodeMaterial({ fog: false, blending: NoBlending, side: DoubleSide })
  const mm = floor(positionView.z.negate().mul(1000).add(0.5))
  m.colorNode = vec4(floor(mm.div(65536)).mod(256), floor(mm.div(256)).mod(256), mm.mod(256), 255).div(255)
  return m
}
