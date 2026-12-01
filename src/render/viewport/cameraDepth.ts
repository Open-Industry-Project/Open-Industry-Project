// What a depth camera draws (RigCamera.depth, cameraFeeds.ts): every surface in the colour of its distance along the
// view axis, in whole millimetres, packed big-endian into red, green and blue (up to 16.7 km), read back and unpacked
// to one 16-bit value a pixel, as a depth or time-of-flight sensor gives it. The renderers take a material each: WebGL
// a GLSL one, WebGPU a node one (cameraDepthNode.ts, registered by createWebGPURenderer so the WebGL bundle never
// carries three/webgpu or three/tsl). Both take instanced and batched meshes, which most parts are drawn as.

import { DoubleSide, NoBlending, ShaderMaterial, type Material } from 'three'
import type { CameraSpec } from '../../core/parts/partCamera'
import { webgpuNodeFactory } from '../renderMode'

const VERTEX = /* glsl */ `
#include <common>
#include <batching_pars_vertex>
varying float vDepth;
void main() {
  #include <batching_vertex>
  #include <begin_vertex>
  #include <project_vertex>
  vDepth = -mvPosition.z;
}`

const FRAGMENT = /* glsl */ `
varying float vDepth;
void main() {
  float mm = floor(vDepth * 1000.0 + 0.5);
  gl_FragColor = vec4(mod(floor(mm / 65536.0), 256.0), mod(floor(mm / 256.0), 256.0), mod(mm, 256.0), 255.0) / 255.0;
}`

let glMaterial: Material | null = null
let gpuMaterial: Material | null = null
let gpuFactory: (() => Material) | null = null

/** Registers the WebGPU depth material's maker (createRenderer.ts). */
export function setDepthNodeFactory(factory: (() => Material) | null): void {
  gpuFactory = factory
  gpuMaterial = null
}

/** The material a depth camera draws every mesh with, for a WebGL renderer or a WebGPU one. */
export function depthMaterial(webgpu: boolean): Material {
  if (webgpu) {
    const make = webgpuNodeFactory(gpuFactory, 'depth camera')
    if (!make) throw new Error('[oip] the WebGPU depth camera material is not registered')
    return (gpuMaterial ??= make())
  }
  glMaterial ??= new ShaderMaterial({ vertexShader: VERTEX, fragmentShader: FRAGMENT, blending: NoBlending, fog: false, side: DoubleSide })
  return glMaterial
}

/** A standard normal draw (Box-Muller). */
function gauss(): number {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random())
}

/** How read-back pixels lie: `stride` bytes a row, and the bottom row first when `flipY` (WebGL's order). */
export type Rows = { stride: number; flipY: boolean }

/**
 * The distances in packed RGBA pixels `raw` laid out as `rows`, in millimetres, rows top to bottom: 0 where nothing
 * was drawn (cleared to transparent), or the surface is beyond `far` or 65.535 m (what 16 bits hold), with `noise`
 * added.
 */
export function unpackDepth(raw: Uint8Array, rows: Rows, spec: Pick<CameraSpec, 'width' | 'height' | 'far' | 'noise'>): Uint16Array<ArrayBuffer> {
  const { width, height } = spec
  const out = new Uint16Array(width * height)
  const far = Math.min(spec.far * 1000, 0xffff)
  for (let y = 0; y < height; y++) {
    const from = (rows.flipY ? height - 1 - y : y) * rows.stride
    for (let x = 0; x < width; x++) {
      const o = from + x * 4
      if (raw[o + 3] === 0) continue
      let mm = raw[o]! * 65536 + raw[o + 1]! * 256 + raw[o + 2]!
      if (spec.noise > 0) mm = Math.round(mm * (1 + spec.noise * gauss()))
      if (mm > 0 && mm <= far) out[y * width + x] = mm
    }
  }
  return out
}
