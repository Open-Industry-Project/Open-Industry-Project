import { plus, times, unit } from '../../core/geometry/affine'
import type { Vec3 } from '../../core/rig/rigPose'
import { keyBelongsToControl, resolveKeyAction } from '../../core/keymap'
import type { KeyActionId } from '../../core/keymap'

const SENSITIVITY = (0.25 * Math.PI) / 180
const PITCH_LIMIT = (89 * Math.PI) / 180
const BASE_SPEED = 5
const SPEED_FACTOR = 1.15
const SPEED_MIN = 0.2
const SPEED_MAX = 50
const BOOST = 3
const DRAG_THRESHOLD_PX = 4

export interface FlightCamera {
  forward(): Vec3
  translate(by: Vec3): void
  orient(pitch: number, yaw: number): void
}

export interface FreelookCallbacks {
  /** A right press released without navigating. */
  onRightClick?: (x: number, y: number) => void
  onStart?: () => void
  onEnd?: () => void
  /**
   * true while the editor camera projects orthographically. Freelook doesn't
   * work in an orthogonal view - the RMB look gesture degrades to a view-plane pan
   * and the Shift+F fly toggle doesn't engage - flying a
   * parallel projection reads as nothing moving.
   */
  isOrthographic?: () => boolean
  /** the ortho pan fallback: slide the camera rig along the view plane by a css-px delta */
  panBy?: (dxPx: number, dyPx: number) => void
  /** an ortho pan gesture began: the view drops focus/follow animations that would fight it */
  onPanStart?: () => void
  /** the wheel changed the fly speed (m/s, before any boost), so the view can show it */
  onSpeedChange?: (speed: number) => void
}

/**
 * Drag with RMB or hold it and press a movement key to fly.
 * Shift+F toggles a button-free flight. Mouse
 * yaws/pitches, WASD moves along the look ray, Q/E down/up (world Y), Shift or
 * Space boosts, wheel scales the base speed, Esc (or Shift+F again) ends it.
 *
 * Uses the Pointer Lock API (like the orbit gizmo) so a sweep is unbounded by
 * the screen edge: while locked we yaw/pitch from relative movementX/Y. We
 * accept Chrome's "press Esc" toast for that. If a browser refuses the lock we
 * fall back to CSS-hidden-cursor client-coordinate deltas (bounded by the edge).
 */
export class Freelook {
  private readonly canvas: HTMLCanvasElement
  private readonly camera: FlightCamera
  private readonly callbacks: FreelookCallbacks
  /** the fly actions currently held (`fly.forward`…), not raw letters: the keymap resolves the
   *  press by physical key, so WASD stays a cluster on AZERTY/QWERTZ instead of scattering */
  private readonly keys = new Set<KeyActionId>()
  private yaw = 0
  private pitch = 0
  private speed = BASE_SPEED
  // Releasing Shift while Space is held keeps the boost on.
  private readonly boostKeys = new Set<string>()
  private lastX = 0
  private lastY = 0
  private isActive = false
  private suspended = false
  private disposed = false
  // Keep the press until release even if Escape or a lost pointer lock ends navigation first.
  private press?: { id: number; pending: boolean; menu: boolean }
  // an RMB freelook gesture is awaiting its (suppressed) contextmenu event
  private flyContextMenu = false
  private flyMenuTimer = 0
  // the RMB gesture is the orthographic view-plane pan, not a flight (see isOrthographic)
  private panning = false

  constructor(canvas: HTMLCanvasElement, camera: FlightCamera, callbacks: FreelookCallbacks = {}) {
    this.canvas = canvas
    this.camera = camera
    this.callbacks = callbacks
    // window+capture, not canvas: while the pointer is locked (or just as the
    // lock releases on RMB-up) Firefox can dispatch contextmenu to the document
    // instead of the canvas, where a canvas-only listener never sees it.
    window.addEventListener('contextmenu', this.onContextMenu, true)
    canvas.addEventListener('pointerdown', this.onPointerDown)
    canvas.addEventListener('wheel', this.onWheel, { passive: false })
    window.addEventListener('pointerup', this.onPointerUp)
    window.addEventListener('pointercancel', this.onPointerCancel)
    window.addEventListener('mousemove', this.onMouseMove)
    window.addEventListener('keydown', this.onKeyDown, true)
    window.addEventListener('keyup', this.onKeyUp, true)
    window.addEventListener('blur', this.onBlur)
    document.addEventListener('pointerlockchange', this.onLockChange)
  }

  get active(): boolean {
    return this.isActive
  }

  /** The wheel and boost keys already control flight speed while the button is down. */
  get pendingFlight(): boolean {
    return !!this.press?.pending && !this.callbacks.isOrthographic?.()
  }

  /** the RMB ortho view-plane pan is in progress (see isOrthographic). The view suspends
   *  OrbitControls' per-frame update for its duration, exactly like a flight: a leftover
   *  damped orbit delta applied mid-pan would rotate the rig under the gesture. */
  get isPanning(): boolean {
    return this.panning
  }

  /** Flight speed in m/s, boost included. */
  get flySpeed(): number {
    return this.speed * (this.boostKeys.size ? BOOST : 1)
  }

  /** Turn look direction by radians (+yaw left, +pitch up). */
  turn(dYaw: number, dPitch: number): void {
    if (!this.isActive) return
    this.yaw += dYaw
    this.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, this.pitch + dPitch))
    this.applyRotation()
  }

  /** pilot mode owns the pointer lock; suspend RMB-fly (and its lock listeners) while it runs */
  setSuspended(suspended: boolean): void {
    this.suspended = suspended
    if (suspended) this.onBlur()
  }

  /**
   * Freelook toggle (Shift+F): start a
   * button-free flight, or end the one in progress. Nothing need be held - Shift+F
   * again, Esc, or losing the pointer lock ends it.
   */
  toggle(): void {
    if (this.isActive) {
      this.end()
      return
    }
    if (this.suspended) return // pilot mode owns the viewport
    if (this.callbacks.isOrthographic?.()) return // no freelook in an orthogonal view
    this.press = undefined
    this.boostKeys.clear()
    this.begin()
  }

  private get locked(): boolean {
    return document.pointerLockElement === this.canvas
  }

  update(dt: number): void {
    if (!this.isActive) return
    const input = (yes: KeyActionId, no: KeyActionId) => Number(this.keys.has(yes)) - Number(this.keys.has(no))
    const f = input('fly.forward', 'fly.back'), r = input('fly.right', 'fly.left'), up = input('fly.up', 'fly.down')
    if (!f && !r && !up) return
    const right: Vec3 = [Math.cos(this.yaw), 0, -Math.sin(this.yaw)]
    const m = plus(times(this.camera.forward(), f), times(right, r))
    m[1] += up
    this.camera.translate(times(unit(m), this.flySpeed * dt))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.onBlur()
    window.removeEventListener('contextmenu', this.onContextMenu, true)
    this.canvas.removeEventListener('pointerdown', this.onPointerDown)
    this.canvas.removeEventListener('wheel', this.onWheel)
    window.removeEventListener('pointerup', this.onPointerUp)
    window.removeEventListener('pointercancel', this.onPointerCancel)
    window.removeEventListener('mousemove', this.onMouseMove)
    window.removeEventListener('keydown', this.onKeyDown, true)
    window.removeEventListener('keyup', this.onKeyUp, true)
    window.removeEventListener('blur', this.onBlur)
    document.removeEventListener('pointerlockchange', this.onLockChange)
  }

  // Losing focus can swallow the release.
  private onBlur = (): void => {
    this.press = undefined
    this.boostKeys.clear()
    this.flyContextMenu = false
    window.clearTimeout(this.flyMenuTimer)
    this.endPan()
    this.end()
  }

  private onPointerCancel = (e: PointerEvent): void => {
    if (this.press?.id === e.pointerId) this.onBlur()
  }

  private endPan(): void {
    if (!this.panning) return
    this.panning = false
    this.canvas.style.cursor = ''
  }

  // Suppress the browser menu over the canvas and for any RMB freelook gesture.
  // Gated (not a blanket window suppressor) so native menus on inspector inputs
  // still work. The press covers a mid-flight contextmenu after the lock drops;
  // flyContextMenu covers the post-release one Firefox retargets to the document.
  private onContextMenu = (e: Event): void => {
    if (this.press || this.isActive || this.flyContextMenu || e.target === this.canvas) {
      e.preventDefault()
      this.flyContextMenu = false
      window.clearTimeout(this.flyMenuTimer)
    }
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (this.suspended) return
    // Alt+RMB is the list-select gesture, not freelook: yield it (the editor
    // controller consumes it). Alt is checked before entering freelook.
    if (e.button !== 2 || this.isActive || this.panning || e.altKey) return
    // A forwarded press on a label can steer the camera but mustn't open a menu through it.
    this.press = { id: e.pointerId, pending: true, menu: e.isTrusted && !e.shiftKey && !e.ctrlKey && !e.metaKey }
    this.lastX = e.clientX
    this.lastY = e.clientY
    if (e.shiftKey) this.boostKeys.add('shift')
  }

  /** common flight setup: seed yaw/pitch from the camera, hide the cursor, grab the lock */
  private begin(): void {
    if (this.press) this.press.pending = false
    this.isActive = true
    this.keys.clear()
    const [x, y, z] = this.camera.forward()
    this.pitch = Math.asin(Math.max(-1, Math.min(1, y)))
    this.yaw = Math.atan2(-x, -z)
    this.canvas.style.cursor = 'none'
    // capture the cursor so a sweep is unbounded; movementX/Y drive the look
    const req = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined
    req?.catch?.(() => {})
    this.callbacks.onStart?.()
  }

  private onPointerUp = (e: PointerEvent): void => {
    const press = this.press
    if (e.button !== 2 || !press || press.id !== e.pointerId) return
    // The contextmenu fires right after this release and Firefox may target it
    // at the document (the lock is exiting), where the canvas check and isActive
    // both miss it. Arm the flag here, not on pointerdown: a multi-second flight
    // would outlive any pointerdown timer and leak the menu. Short fallback so a
    // release that never emits a contextmenu can't eat a later, unrelated menu.
    this.flyContextMenu = true
    window.clearTimeout(this.flyMenuTimer)
    this.flyMenuTimer = window.setTimeout(() => {
      this.flyContextMenu = false
    }, 500)
    this.press = undefined
    this.boostKeys.clear()
    this.endPan()
    this.end()
    if (press.pending && press.menu) this.callbacks.onRightClick?.(this.lastX, this.lastY)
  }

  private onMouseMove = (e: MouseEvent): void => {
    if (this.press?.pending) {
      // The release may have gone to another window.
      if (!(e.buttons & 2)) return this.onBlur()
      // Measure from the original press so small tremors during a long hold don't add up.
      if (Math.hypot(e.clientX - this.lastX, e.clientY - this.lastY) <= DRAG_THRESHOLD_PX) return
      if (this.callbacks.isOrthographic?.()) {
        this.press.pending = false
        this.panning = true
        this.canvas.style.cursor = 'grabbing'
        this.callbacks.onPanStart?.()
      } else {
        this.begin()
      }
    }
    if (this.panning) {
      const dx = e.clientX - this.lastX
      const dy = e.clientY - this.lastY
      this.lastX = e.clientX
      this.lastY = e.clientY
      this.callbacks.panBy?.(dx, dy)
      return
    }
    if (!this.isActive) return
    // locked: relative movement deltas (clientX/Y are frozen). The lastClient
    // fallback covers the frames before the lock engages and a refused lock.
    const dx = this.locked ? e.movementX : e.clientX - this.lastX
    const dy = this.locked ? e.movementY : e.clientY - this.lastY
    this.lastX = e.clientX
    this.lastY = e.clientY
    this.yaw -= dx * SENSITIVITY
    this.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, this.pitch - dy * SENSITIVITY))
    this.applyRotation()
  }

  private onWheel = (e: WheelEvent): void => {
    if (this.press) this.press.menu = false
    if (!this.isActive && !this.pendingFlight) return
    e.preventDefault()
    e.stopPropagation()
    const factor = e.deltaY < 0 ? SPEED_FACTOR : 1 / SPEED_FACTOR
    this.speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, this.speed * factor))
    // reported at the limits too: a notch that changes nothing still says where it stopped
    this.callbacks.onSpeedChange?.(this.speed)
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.press) this.press.menu = false
    // Shift+F freelook toggle. Handled before the active guard so it can also
    // start a flight, and in the capture phase with stopPropagation so the editor's
    // plain-F "focus selection" shortcut never fires for the same press. e.repeat
    // guards against an auto-repeat flicker; a focused text field keeps its Shift+F, by the
    // rule every editor shortcut asks (keyBelongsToControl), so a checkbox a click left
    // focused does not swallow it.
    // The toggle is in the editor keymap (it's pressed from the editor); only the
    // movement below is 'fly' mode.
    if (!e.repeat && resolveKeyAction(e, 'editor') === 'camera.freelook') {
      if (!this.isActive && e.target instanceof HTMLElement && keyBelongsToControl(e, e.target)) return
      this.toggle()
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (e.key === 'Escape' && (this.press?.pending || this.panning || this.isActive)) {
      if (this.press) this.press.pending = false
      this.endPan()
      this.end()
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (!this.isActive && !this.pendingFlight) return
    const action = resolveKeyAction(e, 'fly')
    if (!action) return
    if (action === 'fly.boost') {
      // keyed by the legend, lower-cased ('shift' / ' ') - the RMB path seeds a pre-held Shift
      // the same way, and this key can't move under a layout
      this.boostKeys.add(e.key.toLowerCase())
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (!this.isActive) this.begin()
    this.keys.add(action)
    e.preventDefault()
  }

  private onKeyUp = (e: KeyboardEvent): void => {
    if (!this.isActive && !this.press) return
    const action = resolveKeyAction(e, 'fly')
    if (!action) return
    if (action === 'fly.boost') {
      this.boostKeys.delete(e.key.toLowerCase())
      e.preventDefault()
      return
    }
    this.keys.delete(action)
    e.preventDefault()
  }

  private applyRotation(): void {
    this.camera.orient(this.pitch, this.yaw)
  }

  private end(): void {
    if (!this.isActive) return
    this.isActive = false
    this.keys.clear()
    this.boostKeys.clear()
    this.canvas.style.cursor = ''
    if (this.locked) document.exitPointerLock()
    this.callbacks.onEnd?.()
  }

  // Escape can drop the lock mid-flight. A quick drag can also end before the lock arrives.
  private onLockChange = (): void => {
    if (this.suspended) return // pilot mode owns the lock; don't steal it back
    if (this.locked) {
      if (!this.isActive) document.exitPointerLock()
      return
    }
    if (this.isActive) this.end()
  }
}
