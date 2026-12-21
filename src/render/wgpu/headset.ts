import { cross, fromTRS, inverse, mul, plus, times, unit } from '../../core/geometry/affine'
import { qFromAxisAngle } from '../../core/rig/rigPose'
import type { Viewer } from '../../../engine/renderer/web/oip_renderer.js'
import { CYLINDER } from '../scene/mesh'
import type { Target } from '../scene/piece'
import type { Ray } from '../scene/projection'
import { finish, UNLIT } from '../scene/surface'
import type { Instance, SceneTable } from '../scene/table'
import { XRWalkInput, type XRPad } from '../viewport/xrInput'
import type { Navigation } from './navigation'
import type { HeadMotion, Walk } from './walk'

interface Driver {
  suspend(): void
  resume(): void
  tick(now: number, head: HeadMotion): void
}

interface Active {
  session: XRSession
  space: XRReferenceSpace
  gl: WebGL2RenderingContext
  layer: XRWebGLLayer
  restore(): void
}

function ray({ matrix: m }: XRRigidTransform): Ray {
  return { origin: [m[12]!, m[13]!, m[14]!], direction: [-m[8]!, -m[9]!, -m[10]!] }
}

// WebXR supplies OpenGL clip depth in [-w,w]. The near plane maps to w and the far plane to 0.
export function eyeMatrix(projection: Float32Array, view: Float32Array, worldToRig: number[]) {
  const p = Array.from(projection)
  for (let i = 2; i < 16; i += 4) p[i] = (p[i + 1]! - p[i]!) / 2
  return mul(p, mul(Array.from(view), worldToRig))
}

const live = finish(0xffc233, UNLIT, .85)
const idle = finish(0xffffff, UNLIT, .85)

export class Headset {
  private active?: Active
  private requesting = false
  private disposed = false
  private readonly input = new XRWalkInput()
  private readonly pads: XRPad[] = []
  private readonly eyes = new Float32Array(40)
  private views: readonly XRView[] = []
  private aimHand = 'right'
  private hand: string | null = null
  private line?: Instance<Target>

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly nav: Navigation,
    private readonly walk: Walk,
    private readonly table: SceneTable<Target>,
    private readonly driver: Driver,
  ) {}

  get presenting() { return !!this.active }
  get state() {
    const rig = this.walk.rig
    if (!rig || !this.active) return null
    const laser = this.walk.laser
    return { rig, laser: { hand: this.hand, length: laser?.length ?? 0, live: !!laser?.live } }
  }

  async enter(onChange?: (on: boolean) => void) {
    if (this.active) return true
    if (!navigator.xr || this.requesting || this.disposed) return false
    this.requesting = true
    let session: XRSession | undefined
    try {
      // Request synchronously from the click, before any device setup.
      session = await navigator.xr.requestSession('immersive-vr', { requiredFeatures: ['local-floor'] })
      const gl = this.canvas.getContext('webgl2')
      if (!gl) throw Error('VR requires WebGL 2')
      await gl.makeXRCompatible()
      const space = await session.requestReferenceSpace('local-floor')
      const layer = new XRWebGLLayer(session, gl, {
        alpha: false, depth: false, antialias: false, ignoreDepthValues: true,
      })
      session.updateRenderState({ baseLayer: layer, depthNear: 0.05, depthFar: 2000 })
      if (this.disposed) { await session.end(); return false }
      const { camera, mode, auto } = this.nav
      this.input.reset()
      this.aimHand = 'right'
      this.active = {
        session, space, gl, layer,
        restore: () => {
          onChange?.(false)
          this.nav.setPose(camera.pose, true)
          this.nav.projection(mode, auto, false)
        },
      }
      session.addEventListener('end', this.ended)
      this.driver.suspend()
      onChange?.(true)
      session.requestAnimationFrame(this.frame)
      return true
    } catch (error) {
      if (session) {
        this.ended()
        await session.end().catch(() => {})
        console.warn('[oip] VR presentation failed', error)
      }
      return false
    } finally {
      this.requesting = false
    }
  }

  private readonly frame = (now: number, frame: XRFrame) => {
    const current = this.active
    if (!current || frame.session !== current.session) return
    const { session, space } = current
    session.requestAnimationFrame(this.frame)
    const pose = frame.getViewerPose(space)
    if (!pose?.views.length) return
    this.views = pose.views
    this.pads.length = 0
    for (const src of session.inputSources) {
      if (src.gamepad) this.pads.push({ handedness: src.handedness, axes: src.gamepad.axes, buttons: src.gamepad.buttons })
    }
    const intent = this.input.read(this.pads)
    if (intent.use) this.aimHand = intent.use
    let controller: Ray | undefined
    this.hand = null
    for (const src of session.inputSources) {
      if (src.targetRayMode !== 'tracked-pointer' || (controller && src.handedness !== this.aimHand)) continue
      const at = frame.getPose(src.targetRaySpace, space)
      if (at) {
        controller = ray(at.transform)
        this.hand = src.handedness
      }
    }
    this.driver.tick(now, { ...ray(pose.transform), ...intent, controller })
  }

  updateLaser() {
    const laser = this.walk.laser
    if (!laser) {
      if (this.line) this.table.show(this.line, false)
      return
    }
    const { direction: d, origin, length } = laser
    const right = unit(cross(d, Math.abs(d[1]) > .99 ? [1, 0, 0] : [0, 1, 0]))
    const center = plus(origin, times(d, length / 2))
    const model = [...times(right, .002), 0, ...times(d, length), 0, ...times(cross(right, d), .002), 0, ...center, 1]
    const surface = laser.live ? live : idle
    if (!this.line) this.line = this.table.add({ ignorePick: true }, CYLINDER, surface, model)
    else {
      this.table.show(this.line, true)
      if (this.line.surface !== surface) this.table.paint(this.line, surface)
      this.table.move(this.line, model)
    }
  }

  draw(viewer: Viewer) {
    const rig = this.walk.rig
    if (!this.active || !rig) return
    const { layer, gl } = this.active
    const width = layer.framebufferWidth, height = layer.framebufferHeight
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
    // A runtime can resize the canvas itself before the first eye frame.
    viewer.resize(width, height)
    const worldToRig = inverse(fromTRS(rig.position, qFromAxisAngle([0, 1, 0], rig.yaw)))!
    let offset = 0
    for (const view of this.views) {
      const rect = layer.getViewport(view)
      if (!rect || !rect.width || !rect.height) continue
      // Emulated stereo can split an odd-width window at a half pixel.
      const x = Math.round(rect.x), right = Math.round(rect.x + rect.width)
      const y = Math.round(rect.y), top = Math.round(rect.y + rect.height)
      this.eyes.set(eyeMatrix(view.projectionMatrix, view.transform.inverse.matrix, worldToRig), offset)
      this.eyes.set([x, height - top, right - x, top - y], offset + 16)
      offset += 20
    }
    if (!offset) return
    viewer.draw_eyes(this.eyes.subarray(0, offset))
    // The emulator presents the canvas. Hardware presents a compositor-owned
    // framebuffer in this same context. Copy on the GPU and restore GL state.
    if (layer.framebuffer) {
      const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
      const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
      const scissor = gl.isEnabled(gl.SCISSOR_TEST)
      gl.disable(gl.SCISSOR_TEST)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, layer.framebuffer)
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw)
      if (scissor) gl.enable(gl.SCISSOR_TEST)
    }
  }

  exit() { void this.active?.session.end().catch(this.ended) }

  private readonly ended = () => {
    const was = this.active
    if (!was) return
    was.session.removeEventListener('end', this.ended)
    this.active = undefined
    this.views = []
    if (this.line) this.table.remove(this.line)
    this.line = undefined
    was.restore()
    this.driver.resume()
  }

  dispose() {
    this.disposed = true
    this.exit()
    this.ended()
  }
}
