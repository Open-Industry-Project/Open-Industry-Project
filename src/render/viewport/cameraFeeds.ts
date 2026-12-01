// Camera feeds: the pictures a part's camera links take (RigLink.camera), for a program outside the app (the live
// link, docs/live-link.md "Cameras"). Nothing is rendered until a client asks for a frame, and only that camera is
// drawn then, into its own render target, with the editor's overlays (gizmos, beams, grid, flow arrows) left out.
//
// A camera looks along its link's local +Z with local +Y up, the beam convention. A three.js camera looks along its
// own -Z, so the link's world pose is turned half a turn about Y.

import { Matrix4, PerspectiveCamera, Quaternion, SRGBColorSpace, Vector3, WebGLRenderer, WebGLRenderTarget, type Object3D, type Scene } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { cameraId, type CameraSpec } from '../../core/parts/partCamera'
import { CAMERA_MARK, type CameraMark } from '../parts/sdk/rigCameras'

/** A camera a client may ask for. */
export interface CameraFeedInfo extends CameraSpec {
  /** `<part id>/<link>` */
  id: string
  partId: string
  link: string
}

/** One picture: RGBA, 8 bits a channel, rows top to bottom. */
export interface CameraFrame {
  width: number
  height: number
  rgba: Uint8Array<ArrayBuffer>
}

/** What the feeds need of the view. */
export interface CameraFeedHost {
  renderer(): WebGLRenderer | WebGPURenderer
  scene(): Scene
  /** the part roots by part id */
  partRoots(): Iterable<[string, Object3D]>
  /** what a camera does not see: the editor's own drawings and the floor grid. Hidden for the draw, then put back */
  overlayRoots(): readonly Object3D[]
}

const HALF_TURN_Y = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI)
const _pos = new Vector3()
const _quat = new Quaternion()
const _scale = new Vector3()
const _m = new Matrix4()

type Found = { info: CameraFeedInfo; group: Object3D }

export class CameraFeeds {
  readonly #camera = new PerspectiveCamera()
  readonly #targets = new Map<string, WebGLRenderTarget>()
  /** frames being drawn, so two asks for one camera share one draw */
  readonly #pending = new Map<string, Promise<CameraFrame | null>>()

  constructor(private readonly host: CameraFeedHost) {}

  /** Every camera link of the parts in the scene, at their params now. */
  list(): CameraFeedInfo[] {
    return this.#find().map((f) => f.info)
  }

  /** A picture from camera `id`, or null when the scene has no such camera. */
  capture(id: string): Promise<CameraFrame | null> {
    const pending = this.#pending.get(id)
    if (pending) return pending
    const found = this.#find().find((f) => f.info.id === id)
    if (!found) return Promise.resolve(null)
    const p = this.#draw(found).finally(() => this.#pending.delete(id))
    this.#pending.set(id, p)
    return p
  }

  /** Free the render targets of cameras gone from the scene, or all of them. */
  prune(all = false): void {
    const live = all ? new Set<string>() : new Set(this.#find().map((f) => f.info.id))
    for (const [id, rt] of this.#targets) {
      if (live.has(id)) continue
      rt.dispose()
      this.#targets.delete(id)
    }
  }

  dispose(): void {
    this.prune(true)
  }

  #find(): Found[] {
    const out: Found[] = []
    for (const [partId, root] of this.host.partRoots()) {
      root.traverse((o) => {
        const mark = o.userData[CAMERA_MARK] as CameraMark | undefined
        if (!mark) return
        out.push({ info: { id: cameraId(partId, mark.link), partId, link: mark.link, ...mark.spec }, group: o })
      })
    }
    return out
  }

  async #draw({ info, group }: Found): Promise<CameraFrame> {
    const renderer = this.host.renderer()
    const scene = this.host.scene()
    const { width, height } = info
    let rt = this.#targets.get(info.id)
    if (!rt || rt.width !== width || rt.height !== height) {
      rt?.dispose()
      rt = new WebGLRenderTarget(width, height, { depthBuffer: true })
      // encoded as the screen is, so the bytes read back are the colours a picture shows
      rt.texture.colorSpace = SRGBColorSpace
      this.#targets.set(info.id, rt)
    }
    const cam = this.#camera
    group.updateWorldMatrix(true, false)
    _m.copy(group.matrixWorld).decompose(_pos, _quat, _scale)
    cam.position.copy(_pos)
    cam.quaternion.copy(_quat).multiply(HALF_TURN_Y)
    cam.fov = info.fovDeg
    cam.aspect = width / height
    cam.near = info.near
    cam.far = info.far
    cam.updateProjectionMatrix()
    cam.updateMatrixWorld(true)

    const hidden = this.host.overlayRoots().filter((o) => o.visible)
    for (const o of hidden) o.visible = false
    const before = renderer.getRenderTarget()
    try {
      renderer.setRenderTarget(rt)
      renderer.render(scene, cam)
    } finally {
      // (the union of the two renderers types each one's getter by its own target class: this is the one it gave)
      renderer.setRenderTarget(before as WebGLRenderTarget | null)
      for (const o of hidden) o.visible = true
    }

    const row = width * 4
    if (renderer instanceof WebGLRenderer) {
      const raw = new Uint8Array(row * height)
      await renderer.readRenderTargetPixelsAsync(rt, 0, 0, width, height, raw)
      // WebGL reads from the bottom row up
      const rgba = new Uint8Array(raw.length)
      for (let y = 0; y < height; y++) rgba.set(raw.subarray((height - 1 - y) * row, (height - y) * row), y * row)
      return { width, height, rgba }
    }
    const raw = new Uint8Array((await renderer.readRenderTargetPixelsAsync(rt, 0, 0, width, height)).buffer)
    // WebGPU pads each row to a multiple of 256 bytes
    const stride = raw.length / height
    if (stride === row) return { width, height, rgba: raw.slice(0, row * height) as Uint8Array<ArrayBuffer> }
    const rgba = new Uint8Array(row * height)
    for (let y = 0; y < height; y++) rgba.set(raw.subarray(y * stride, y * stride + row), y * row)
    return { width, height, rgba }
  }
}
