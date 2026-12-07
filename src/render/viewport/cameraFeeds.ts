// Camera feeds: the pictures a part's camera links take (RigLink.camera), for a program outside the app (the live
// link, docs/live-link.md "Cameras"). Nothing is rendered until a client asks for a frame, and only that camera is
// drawn then, into its own render target, with the editor's overlays (gizmos, beams, grid, flow arrows) left out.
//
// A camera looks along its link's local +Z with local +Y up, the beam convention. A three.js camera looks along its
// own -Z, so the link's world pose is turned half a turn about Y.

import { Color, HalfFloatType, NoColorSpace, PerspectiveCamera, Quaternion, Vector3, WebGLRenderer, WebGLRenderTarget, type Material, type Mesh, type Object3D, type Scene } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { cameraId, type CameraSpec } from '../../core/parts/partCamera'
import type { ProfileSpec } from '../../core/parts/partProfile'
import { CAMERA_MARK, type CameraMark } from '../parts/sdk/rigCameras'
import { depthMaterial, unpackDepth, type Rows } from './cameraDepth'
import { drawOutput } from './cameraOutput'

/** A camera a client may ask for. */
export interface CameraFeedInfo extends CameraSpec {
  /** `<part id>/<link>` */
  id: string
  partId: string
  link: string
  /** a profiler's link (RigLink.profile): what its one-pixel-high depth picture is turned into */
  profile?: ProfileSpec
}

/** One picture, rows top to bottom, with the camera that took it: RGBA at 8 bits a channel from a colour camera, the
 *  distance in millimetres a pixel from a depth one (0: nothing within reach). */
export type CameraFrame = { camera: CameraFeedInfo; rgba: Uint8Array<ArrayBuffer> } | { camera: CameraFeedInfo; mm: Uint16Array<ArrayBuffer> }

/** What the feeds need of the view. */
export interface CameraFeedHost {
  renderer(): WebGLRenderer | WebGPURenderer
  scene(): Scene
  /** the camera links' groups now, each carrying its CAMERA_MARK, with their part's id */
  cameras(): Iterable<{ partId: string; group: Object3D }>
  /** what a camera does not see: the editor's own drawings. Hidden for the draw, then put back */
  hiddenRoots(): readonly Object3D[]
}

const HALF_TURN_Y = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI)
const _scale = new Vector3()
/** multisampling of a colour camera's draw, so edges are smooth as in the viewport. Never a depth camera's: a sample
 *  blend of packed distances is no distance */
const SAMPLES = 4
const _clear = new Color()
const BLACK = new Color(0, 0, 0)

type Found = { info: CameraFeedInfo; group: Object3D }
/** a camera's render targets: the scene is drawn into `rt`. A colour camera's (linear and high-range, antialiased)
 *  reaches `out` through the output step (cameraOutput.ts); a depth camera's holds packed distances and is read as it
 *  is (`out` null). `raw` is the buffer the read pixels land in */
type Target = { rt: WebGLRenderTarget; out: WebGLRenderTarget | null; raw: Uint8Array<ArrayBuffer> | null }
const disposeTarget = (t: Target): void => {
  t.rt.dispose()
  t.out?.dispose()
}

export class CameraFeeds {
  readonly #camera = new PerspectiveCamera()
  readonly #targets = new Map<string, Target>()
  /** frames being drawn, so two asks for one camera share one draw */
  readonly #pending = new Map<string, Promise<CameraFrame | null>>()

  constructor(private readonly host: CameraFeedHost) {}

  /** Every camera link of the parts in the scene, at their params now. */
  list(): CameraFeedInfo[] {
    return this.#find().map((f) => f.info)
  }

  /** A picture from camera `id`, or null when the scene has no such camera, or `want` refuses it. */
  capture(id: string, want?: (info: CameraFeedInfo) => boolean): Promise<CameraFrame | null> {
    const pending = this.#pending.get(id)
    if (pending) return want ? pending.then((f) => (f && want(f.camera) ? f : null)) : pending
    const all = this.#find()
    // the targets of cameras gone from the scene are freed here, the one place that asks for pictures
    for (const [old, t] of this.#targets) {
      // a draw still reading its target keeps it until the read is done
      if (all.some((f) => f.info.id === old) || this.#pending.has(old)) continue
      disposeTarget(t)
      this.#targets.delete(old)
    }
    const found = all.find((f) => f.info.id === id)
    if (!found || (want && !want(found.info))) return Promise.resolve(null)
    const p = this.#draw(found).finally(() => this.#pending.delete(id))
    this.#pending.set(id, p)
    return p
  }

  dispose(): void {
    for (const t of this.#targets.values()) disposeTarget(t)
    this.#targets.clear()
  }

  #find(): Found[] {
    const out: Found[] = []
    for (const { partId, group } of this.host.cameras()) {
      const mark = group.userData[CAMERA_MARK] as CameraMark | undefined
      if (mark) out.push({ info: { id: cameraId(partId, mark.link), partId, link: mark.link, ...mark.spec, ...(mark.profile ? { profile: mark.profile } : {}) }, group })
    }
    return out
  }

  #target(info: CameraFeedInfo): Target {
    const { width, height, depth } = info
    let t = this.#targets.get(info.id)
    if (!t || t.rt.width !== width || t.rt.height !== height || (t.out === null) !== depth) {
      if (t) disposeTarget(t)
      if (depth) {
        // packed numbers, which no colour conversion may touch
        const rt = new WebGLRenderTarget(width, height, { depthBuffer: true })
        rt.texture.colorSpace = NoColorSpace
        t = { rt, out: null, raw: null }
      } else {
        // light above 1 survives to the tone mapping, as in the viewport's own passes
        const rt = new WebGLRenderTarget(width, height, { depthBuffer: true, type: HalfFloatType, samples: SAMPLES })
        // the output step writes the picture's bytes, already encoded: no conversion on top
        const out = new WebGLRenderTarget(width, height, { depthBuffer: false })
        out.texture.colorSpace = NoColorSpace
        t = { rt, out, raw: null }
      }
      this.#targets.set(info.id, t)
    }
    return t
  }

  async #draw({ info, group }: Found): Promise<CameraFrame> {
    const renderer = this.host.renderer()
    const scene = this.host.scene()
    const { width, height } = info
    const target = this.#target(info)
    const { rt } = target
    const cam = this.#camera
    group.updateWorldMatrix(true, false)
    group.matrixWorld.decompose(cam.position, cam.quaternion, _scale)
    cam.quaternion.multiply(HALF_TURN_Y)
    cam.fov = info.fovDeg
    cam.aspect = width / height
    cam.near = info.near
    cam.far = info.far
    cam.updateProjectionMatrix()
    cam.updateMatrixWorld(true)

    const hidden = this.host.hiddenRoots().filter((o) => o.visible)
    for (const o of hidden) o.visible = false
    const before = renderer.getRenderTarget()
    // a depth picture: every mesh in the colour of its distance, over a transparent clear that reads as no return
    const restore = info.depth ? drawDepth(renderer, scene) : null
    try {
      renderer.setRenderTarget(rt)
      renderer.render(scene, cam)
      if (target.out) drawOutput(renderer, rt, target.out)
    } finally {
      // (the union of the two renderers types each one's getter by its own target class: this is the one it gave)
      renderer.setRenderTarget(before as WebGLRenderTarget | null)
      for (const o of hidden) o.visible = true
      restore?.()
    }
    const read = target.out ?? rt

    const row = width * 4
    let raw: Uint8Array<ArrayBuffer>
    let rows: Rows
    if (renderer instanceof WebGLRenderer) {
      raw = target.raw ??= new Uint8Array(row * height)
      await renderer.readRenderTargetPixelsAsync(read, 0, 0, width, height, raw)
      // WebGL reads from the bottom row up
      rows = { stride: row, flipY: true }
    } else {
      const pixels = await renderer.readRenderTargetPixelsAsync(read, 0, 0, width, height)
      raw = new Uint8Array(pixels.buffer as ArrayBuffer, pixels.byteOffset, pixels.byteLength)
      // WebGPU pads each row to a multiple of 256 bytes
      rows = { stride: raw.length / height, flipY: false }
    }
    if (info.depth) return { camera: info, mm: unpackDepth(raw, rows, info) }
    const rgba = new Uint8Array(row * height)
    for (let y = 0; y < height; y++) {
      const from = (rows.flipY ? height - 1 - y : y) * rows.stride
      rgba.set(raw.subarray(from, from + row), y * row)
    }
    return { camera: info, rgba }
  }
}

/** A see-through cue that occludes nothing (a spawner's drop cone, a despawner's mouth: transparent, no depth write). */
const isCue = (m: Material): boolean => m.transparent && !m.depthWrite

/** Set `scene` up for a depth draw; the function returned puts it back. The depth material draws every mesh solid,
 *  so the cues are hidden for the draw: a sensor would see through them. */
function drawDepth(renderer: WebGLRenderer | WebGPURenderer, scene: Scene): () => void {
  const { background, overrideMaterial } = scene
  const clearAlpha = renderer.getClearAlpha()
  renderer.getClearColor(_clear)
  const cues: Object3D[] = []
  scene.traverseVisible((o) => {
    const m = (o as Mesh).isMesh ? (o as Mesh).material : undefined
    if (m && (Array.isArray(m) ? m.length > 0 && m.every(isCue) : isCue(m))) cues.push(o)
  })
  for (const o of cues) o.visible = false
  scene.background = null
  scene.overrideMaterial = depthMaterial(!(renderer instanceof WebGLRenderer))
  renderer.setClearColor(BLACK, 0)
  return () => {
    scene.background = background
    scene.overrideMaterial = overrideMaterial
    renderer.setClearColor(_clear, clearAlpha)
    for (const o of cues) o.visible = true
  }
}
