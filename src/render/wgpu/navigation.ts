import { dot, minus, plus, times } from '../../core/geometry/affine'
import { activeNav, middleDragAction } from '../../core/navigation'
import type { Vec3 } from '../../core/rig/rigPose'
import type { PartInstance } from '../../core/types'
import { DEFAULT_CAMERA_POSE, type FocusOptions, type IRenderView, type ProjectionMode, type ViewDirection } from '../api'
import { axisViewDir, clickedAxis, ease, frame, maxDistance, maxPolar, minPolar, orbitAngles, spherical } from '../scene/framing'
import { poseOf, Projection, rayPlane, type Pose, type Rect } from '../scene/projection'
import { centre, type Queries } from '../scene/queries'
import { WHEEL_ZOOM, wheelZoomLog, zoomAt } from '../scene/wheel'
import { Freelook } from '../viewport/freelook'
import { snapOrbitAngles } from '../viewport/orbitSnap'
import type { Mouse3dMotion } from '../../core/mouse3d'
import { applyMouse3d, Mouse3dNavState, pickMouse3dPivot, setMouse3dMotion } from './mouse3d'

type XY = { x: number; y: number }
/** Where an orbit turns from. `at` is the camera it last left. */
type OrbitBase = { from: Projection; at: Projection; pivot: Vec3; theta: number; phi: number }
/** `start` is what a cancelled gesture goes back to. */
type Orbit = OrbitBase & { start: Projection; auto: boolean; action: 'orbit' | 'pan'; finish?: () => void }
type Follow = { ids: readonly string[]; center: Vec3 }
/** Two fingers on the glass. `centre` and `span` are where the last frame left them. The others are where the
 *  current stretch of travel began, which decides whether the fingers are panning or pinching. */
type Pair = { centre: XY; span: number; fromCentre: XY; fromSpan: number; zooming: boolean }
type Transition = { from: Projection; to: Projection; t: number; axis: boolean }

/** A finger travels this far (px) before it orbits, so the first finger of a pair does not turn the view. */
const TOUCH_SLOP = 8
/** The gap between two fingers changes this much (px), and by more than their centre travels, before they zoom. */
const PINCH_SLOP = 16
/** Travel (px) after which the pinch test starts over, so a pinch at the end of a long pan still zooms. */
const PINCH_WINDOW = 40

function between(a: XY, b: XY) {
  return { centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: Math.hypot(a.x - b.x, a.y - b.y) }
}
function moved(camera: Projection, by: Vec3) { return poseOf(plus(camera.eye, by), plus(camera.target, by)) }
function perspective(p: Projection) { return p.ortho ? 'orthographic' : 'perspective' }

export class Navigation {
  private readonly flight: Freelook
  private readonly mouse3d = new Mouse3dNavState()
  private readonly pointers = new Map<number, XY>()
  private readonly detach = new AbortController()
  private orbit?: Orbit
  private pair?: Pair
  /** the first finger is down and has not travelled TOUCH_SLOP */
  private touchHeld = false
  private following?: Follow
  private pivot: Vec3 = [0, 0, 0]
  private zoom = 0
  private transition?: Transition
  private autoView?: Projection
  private settle = 0
  private readonly canvas: HTMLCanvasElement
  private readonly wake: () => void
  private readonly queries: Queries
  camera: Projection
  pilot = false
  selection: readonly string[] = []
  onProjectionChanged: IRenderView['onProjectionChanged'] = null
  onRightClick: IRenderView['onRightClick'] = null
  onCameraSettled: IRenderView['onCameraSettled'] = null

  constructor(canvas: HTMLCanvasElement, queries: Queries, wake: () => void, speedChanged: (speed: number) => void) {
    this.canvas = canvas
    this.queries = queries
    this.wake = wake
    this.camera = new Projection(DEFAULT_CAMERA_POSE, 'perspective', this.bounds())
    const { signal } = this.detach
    canvas.style.touchAction = 'none'
    canvas.addEventListener('pointerdown', this.down, { signal, capture: true })
    canvas.addEventListener('pointermove', this.move, { signal })
    canvas.addEventListener('pointermove', this.trackPointer, { signal })
    canvas.addEventListener('pointerleave', this.clearPointer, { signal })
    canvas.addEventListener('lostpointercapture', this.up, { signal })
    window.addEventListener('pointerup', this.up, { signal })
    window.addEventListener('pointercancel', this.up, { signal })
    window.addEventListener('blur', this.release, { signal })
    window.addEventListener('keydown', this.key, { signal, capture: true })
    canvas.addEventListener('wheel', this.wheel, { signal, passive: false })
    this.flight = new Freelook(canvas, {
      forward: () => this.camera.forward,
      translate: by => this.change(moved(this.camera, by)),
      orient: (pitch, yaw) => {
        const dir = spherical(yaw + Math.PI, Math.PI / 2 - pitch)
        this.change(poseOf(this.camera.eye, plus(this.camera.eye, times(dir, this.camera.distance))))
      },
    }, {
      isOrthographic: () => this.camera.ortho,
      panBy: (x, y) => this.pan(x, y),
      onStart: () => { this.interrupt(); this.stopFollow() },
      onPanStart: () => this.interrupt(),
      onSpeedChange: speedChanged,
      onRightClick: (x, y) => this.onRightClick?.(x, y),
    })
  }

  private bounds(): Rect {
    const { left, top, width, height } = this.canvas.getBoundingClientRect()
    return { left, top, width: width || 1, height: height || 1 }
  }

  layout() {
    const b = this.bounds(), a = this.camera.rect
    if (b.width !== a.width || b.height !== a.height || b.left !== a.left || b.top !== a.top) {
      this.camera = new Projection(this.camera.pose, this.mode, b)
      this.wake()
    }
  }

  get mode(): ProjectionMode { return perspective(this.camera) }
  get auto() { return !!this.autoView }
  get navigating() { return this.pilot || this.flight.active }
  get ownsFlightControls() { return this.flight.active || this.flight.pendingFlight }
  get resting() { return this.transition?.to.pose ?? this.camera.pose }

  setPilot(active: boolean) {
    this.pilot = active
    this.flight.setSuspended(active)
    this.interrupt()
    this.release()
    this.stopFollow()
  }

  private interrupt() {
    this.transition = undefined
    this.zoom = 0
    this.wake()
  }

  change(pose: Pose) {
    this.camera = new Projection(pose, this.mode, this.camera.rect)
    this.settle = 0.18
    this.wake()
  }

  projection(mode: ProjectionMode, auto = false, notify = true) {
    const changed = this.mode !== mode || this.auto !== auto
    this.autoView = auto && mode === 'orthographic' ? this.camera : undefined
    if (!changed) return
    this.camera = new Projection(this.camera.pose, mode, this.camera.rect)
    this.settle = 0.18
    if (notify) this.onProjectionChanged?.(mode)
    this.wake()
  }

  setPose(pose: Pose, instant = false, axis = false) {
    this.interrupt()
    if (instant) this.change(pose)
    else this.transition = { from: this.camera, to: new Projection(pose, this.mode, this.camera.rect), t: 0, axis }
  }

  clickAxis(dir: Vec3) { this.snap(clickedAxis(this.camera, dir, !!this.transition)) }

  snap(dir: ViewDirection) {
    const axis = axisViewDir(dir)
    if (!axis) return
    const at = this.camera.target
    const eye = plus(at, times(axis, Math.max(1.5, this.camera.distance)))
    this.setPose(poseOf(eye, at), false, true)
  }

  focus(parts: Iterable<PartInstance>, ids: readonly string[], opts?: FocusOptions) {
    const { pose, sight } = frame(this.queries, parts, this.camera, ids, opts)
    this.setPose(pose, opts?.instant)
    return sight
  }

  private anchor(ids: readonly string[]) {
    let sum: Vec3 = [0, 0, 0], count = 0
    for (const id of ids) {
      const at = this.queries.partWorldPosition(id)
      if (at) { sum = plus(sum, at); count++ }
    }
    return count ? times(sum, 1 / count) : null
  }

  follow(ids: readonly string[]) {
    const center = this.anchor(ids)
    this.following = center ? { ids: [...ids], center } : undefined
  }

  get follows() { return !!this.following }
  /** the ids the camera follows, or undefined */
  get followed(): readonly string[] | undefined { return this.following?.ids }
  stopFollow() { this.following = undefined }

  private updateFollow(f: Follow) {
    const next = this.anchor(f.ids)
    if (!next) return this.stopFollow()
    const delta = minus(next, f.center)
    if (!dot(delta, delta)) return
    f.center = next
    const a = this.transition
    if (a) a.to = new Projection(moved(a.to, delta), this.mode, this.camera.rect)
    else this.change(moved(this.camera, delta))
  }

  private pan(x: number, y: number) {
    const p = this.camera
    this.change(moved(p, plus(times(p.right, -p.metres(x)), times(p.up, p.metres(y)))))
  }

  begin(action: 'orbit' | 'pan' = 'orbit', finish?: () => void) {
    if (this.orbit) this.end()
    this.interrupt()
    this.orbit = { action, finish, start: this.camera, auto: this.auto, ...this.orbitBase(action) }
  }

  private orbitBase(action: Orbit['action']): OrbitBase {
    const p = this.camera
    const box = action === 'orbit' && this.selection.length && activeNav().orbitSelection ? this.queries.bounds(this.selection) : null
    const selected = box && centre(box)
    const pivot = selected && p.project(selected).visible ? selected : p.target
    return { from: p, at: p, pivot, ...orbitAngles(p) }
  }

  drag(dx: number, dy: number, alt: boolean) {
    const o = this.orbit
    if (!o) return
    if (o.action === 'pan') return this.pan(dx, dy)
    // A pinch, the wheel or a followed part moved the camera since the last turn. Turn from where it is now.
    if (this.camera !== o.at) Object.assign(o, this.orbitBase(o.action))
    const k = 2 * Math.PI / this.camera.rect.height
    o.theta -= dx * k
    o.phi = Math.max(minPolar, Math.min(maxPolar, o.phi - dy * k))
    const stop = alt ? snapOrbitAngles(o.theta, o.phi, minPolar, maxPolar) : null
    const axis = spherical(stop?.theta ?? o.theta, stop?.phi ?? o.phi)
    const p = o.from
    const offset = minus(o.pivot, p.target)
    const next = new Projection(poseOf(plus(p.target, times(axis, p.distance)), p.target), this.mode, p.rect)
    const shift = plus(plus(times(next.right, dot(offset, p.right)), times(next.up, dot(offset, p.up))), times(next.forward, dot(offset, p.forward)))
    this.change(moved(next, minus(offset, shift)))
    if (stop?.axis && (!this.camera.ortho || this.auto)) this.projection('orthographic', true)
    o.at = this.camera
  }

  end(cancel = false) {
    if (cancel && this.orbit) {
      this.change(this.orbit.start.pose)
      this.projection(perspective(this.orbit.start), this.orbit.auto)
    }
    const finish = this.orbit?.finish
    this.orbit = undefined
    for (const id of this.pointers.keys()) {
      if (this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id)
    }
    this.pointers.clear()
    this.pair = undefined
    this.touchHeld = false
    finish?.()
  }

  setMouse3dMotion(m: Mouse3dMotion | null) {
    setMouse3dMotion(this.mouse3d, m)
    if (m) this.wake()
  }

  private readonly trackPointer = (e: PointerEvent) => {
    this.mouse3d.pointer = { x: e.clientX, y: e.clientY }
  }

  private readonly clearPointer = () => {
    this.mouse3d.pointer = null
  }

  private readonly release = () => this.end()

  private readonly key = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !this.orbit) return
    this.end(true)
    e.preventDefault()
    e.stopImmediatePropagation()
  }

  private readonly down = (e: PointerEvent) => {
    if (this.navigating) return
    if (e.button === 2 && this.orbit) {
      this.end(true)
      e.preventDefault()
      e.stopImmediatePropagation()
      return
    }
    if (e.pointerType !== 'touch' && e.button !== 1) return
    if (e.pointerType === 'touch' && e.defaultPrevented) return
    e.preventDefault()
    if (this.canvas.hasPointerCapture(e.pointerId) || e.buttons) {
      try { this.canvas.setPointerCapture(e.pointerId) } catch { /* a synthetic press has no native pointer */ }
    }
    if (!this.pointers.size) {
      this.begin(e.pointerType === 'touch' ? 'orbit' : middleDragAction(e.shiftKey))
      this.touchHeld = e.pointerType === 'touch'
    }
    this.movePair()
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    this.startPair()
  }

  private startPair() {
    const [a, b] = this.pointers.values()
    this.pair = undefined
    if (!a || !b) return
    const { centre, span } = between(a, b)
    this.pair = { centre, span, fromCentre: centre, fromSpan: span, zooming: false }
    this.touchHeld = false
    // The finger that stays down when the other lifts goes on panning. Fingers rarely lift together, and an orbit
    // here would turn the view at the end of every pan.
    if (this.orbit) this.orbit.action = 'pan'
  }

  /** Runs once a frame, after both fingers' events: each finger moves in its own event, and between the two an
   *  even pan looks like a pinch. */
  private movePair() {
    const pair = this.pair
    if (!pair) return
    const [a, b] = this.pointers.values()
    if (!a || !b) return
    const { centre, span } = between(a, b)
    const dx = centre.x - pair.centre.x, dy = centre.y - pair.centre.y
    if (dx || dy) this.pan(dx, dy)
    if (pair.zooming) {
      if (span && pair.span && span !== pair.span) this.dolly(Math.log(pair.span / span), this.camera.target)
    } else {
      const travel = Math.hypot(centre.x - pair.fromCentre.x, centre.y - pair.fromCentre.y)
      if (Math.abs(span - pair.fromSpan) > Math.max(PINCH_SLOP, travel)) pair.zooming = true
      else if (travel > PINCH_WINDOW) {
        pair.fromCentre = centre
        pair.fromSpan = span
      }
    }
    pair.centre = centre
    pair.span = span
  }

  private readonly move = (e: PointerEvent) => {
    const last = this.pointers.get(e.pointerId)
    if (!last || !this.orbit) return
    // A native menu or another window can consume the release.
    if (e.pointerType !== 'touch' && !(e.buttons & 4)) return this.end((e.buttons & 2) !== 0)
    const x = e.clientX, y = e.clientY
    if (this.touchHeld) {
      if (Math.hypot(x - last.x, y - last.y) <= TOUCH_SLOP) return
      this.touchHeld = false
    } else if (!this.pair) this.drag(x - last.x, y - last.y, e.altKey)
    last.x = x
    last.y = y
    if (this.pair) this.wake()
  }

  private readonly up = (e: PointerEvent) => {
    if (!this.pointers.has(e.pointerId)) return
    this.movePair()
    this.pointers.delete(e.pointerId)
    if (this.pointers.size) this.startPair()
    else this.end()
  }

  private dolly(amount: number, pivot: Vec3) {
    const { eye, target, ortho } = this.camera
    const at = zoomAt(eye, target, pivot, amount, { orthographic: ortho, maxDistance, floorY: 0 })
    this.change(poseOf(at.eye, at.target))
  }

  readonly wheel = (e: WheelEvent) => {
    if (this.pilot || this.ownsFlightControls) return
    e.preventDefault()
    const amount = activeNav().invertZoom && !e.ctrlKey ? -wheelZoomLog(e) : wheelZoomLog(e)
    if (!amount) return
    this.transition = undefined
    const ray = this.camera.ray(e.clientX, e.clientY)
    this.pivot = this.queries.cast(ray, this.camera.far)[0]?.point ?? rayPlane(ray, [0, 0, 0], [0, 1, 0])
      ?? rayPlane(ray, this.camera.target, this.camera.forward) ?? this.camera.target
    this.zoom += amount
    this.wake()
  }

  tick(dt: number, vrPresenting = false) {
    if (this.pilot) return
    this.movePair()
    applyMouse3d(this.mouse3d, {
      camera: () => this.camera,
      blocked: vrPresenting || this.flight.isPanning || !!this.orbit,
      flying: this.flight.active,
      flySpeed: this.flight.flySpeed,
      onStart: () => { this.interrupt(); this.stopFollow() },
      pickPivot: (pointer) => pickMouse3dPivot(this.camera, this.queries, this.selection, pointer),
      applyPose: (pose) => this.change(pose),
      turn: (dYaw, dPitch) => this.flight.turn(dYaw, dPitch),
      translate: (by) => this.change(moved(this.camera, by)),
    }, dt)
    if (this.flight.active) return this.flight.update(dt)
    if (this.following) this.updateFollow(this.following)
    const a = this.transition
    if (a) {
      a.t = Math.min(1, a.t + dt / 0.25)
      this.change(ease(a.from, a.to, a.t))
      if (a.t === 1) {
        this.transition = undefined
        if (a.axis && (!this.camera.ortho || this.auto)) this.projection('orthographic', true)
      }
    }
    if (this.zoom) {
      let delta = this.zoom * (1 - Math.exp(-dt / WHEEL_ZOOM.smoothTau))
      if (Math.abs(this.zoom - delta) < 0.0001) delta = this.zoom
      this.zoom -= delta
      this.dolly(delta, this.pivot)
    }
    if (!this.transition && this.autoView) {
      // At the top pole, an orbit can rotate the screen without changing the forward vector.
      const { right, up, forward } = this.autoView
      const p = this.camera
      if (dot(right, p.right) + dot(up, p.up) + dot(forward, p.forward) < 1 + 2 * Math.cos(0.01)) this.projection('perspective')
    }
    if (this.settle && !this.orbit && !this.zoom && !this.transition && !this.following && !this.mouse3d.active) {
      this.settle = Math.max(0, this.settle - dt)
      if (!this.settle) this.onCameraSettled?.(this.camera.pose, this.mode)
    }
  }

  dispose() {
    this.end()
    this.detach.abort()
    this.flight.dispose()
  }
}
