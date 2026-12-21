import { dot, times } from '../../core/geometry/affine'
import { axes, axisColors, type Point } from '../scene/ink'
import type { Projection } from '../scene/projection'
import type { Navigation } from './navigation'

const size = 80
const center = size / 2
const inset = 8
const radius = 8
const reach = center - radius - 2
const gap = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const nativeThrottleMs = 33

function sameBasis(basis: Float64Array, p: Projection) {
  const { forward: f, right: r, up: u } = p
  return Math.abs(basis[0]! - f[0]) <= 1e-4 && Math.abs(basis[1]! - f[1]) <= 1e-4 && Math.abs(basis[2]! - f[2]) <= 1e-4 &&
    Math.abs(basis[3]! - r[0]) <= 1e-4 && Math.abs(basis[4]! - r[1]) <= 1e-4 && Math.abs(basis[5]! - r[2]) <= 1e-4 &&
    Math.abs(basis[6]! - u[0]) <= 1e-4 && Math.abs(basis[7]! - u[1]) <= 1e-4 && Math.abs(basis[8]! - u[2]) <= 1e-4
}

function copyBasis(basis: Float64Array, p: Projection) {
  basis[0] = p.forward[0]; basis[1] = p.forward[1]; basis[2] = p.forward[2]
  basis[3] = p.right[0]; basis[4] = p.right[1]; basis[5] = p.right[2]
  basis[6] = p.up[0]; basis[7] = p.up[1]; basis[8] = p.up[2]
}

function sameRect(a: Projection['rect'], b: Projection['rect']) {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

/** The same back-to-front order determines which marker is drawn and picked on top. */
export function layoutAxes(p: Projection, pointer?: Point) {
  const c = { x: p.rect.left + p.rect.width - inset - center, y: p.rect.top + inset + center }
  const balls = axes.flatMap((axis, i) => [1, -1].map(sign => {
    const dir = times(axis, sign)
    const depth = -dot(p.forward, dir)
    return {
      i, sign, dir, depth, opacity: Math.min(1, 1 + 0.65 * depth),
      x: c.x + reach * dot(p.right, dir), y: c.y - reach * dot(p.up, dir),
    }
  })).sort((a, b) => a.depth - b.depth)
  let hit
  if (pointer) {
    for (const b of balls) if (b.dir[1] !== -1 && gap(pointer, b) < radius) hit = b
  }
  return { c, balls, hit }
}

const colors = axisColors.map(color => {
  const base = [color >> 16, (color >> 8) & 255, color & 255]
  const bright = base.map(c => c + (255 - c) * 0.25)
  const shades = (rgb: number[]) => ({
    face: rgb.join(','), inner: rgb.map(c => c * 0.6).join(','),
  })
  return { normal: shades(base), hover: shades(bright) }
})

function disc(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  ctx.beginPath()
  ctx.arc(x, y, r, 0, 2 * Math.PI)
  ctx.fillStyle = color
  ctx.fill()
}

function drawAxes(ctx: CanvasRenderingContext2D, { c, balls, hit }: ReturnType<typeof layoutAxes>, hover: boolean) {
  ctx.clearRect(0, 0, size, size)
  if (hover) disc(ctx, center, center, center, 'rgba(128,128,128,0.25)')
  ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineWidth = 1.5
  for (const b of balls) {
    const dx = b.x - c.x, dy = b.y - c.y
    const x = center + dx, y = center + dy
    const active = hit === b
    const alpha = active ? 1 : b.opacity
    const color = colors[b.i]![active ? 'hover' : 'normal']
    const face = 'rgba(' + color.face + ',' + alpha + ')'
    const length = Math.hypot(dx, dy)
    if (b.sign > 0 && length > 0.001) {
      // Stop just short of the circle so the spoke stays out of translucent markers.
      const ux = dx / length, uy = dy / length
      const end = Math.max(0, length - radius - 0.5)
      ctx.beginPath()
      ctx.moveTo(center + ux * 0.5, center + uy * 0.5)
      ctx.lineTo(center + ux * end, center + uy * end)
      ctx.strokeStyle = face
      ctx.stroke()
    }
    disc(ctx, x, y, radius, face)
    if (b.sign < 0) disc(ctx, x, y, radius * 0.8, 'rgba(' + color.inner + ',' + alpha + ')')
    if (b.sign > 0 || active) {
      ctx.fillStyle = active ? '#fff' : 'rgba(0,0,0,' + alpha * 0.6 + ')'
      ctx.fillText((b.sign < 0 ? '-' : '') + 'XYZ'[b.i]!, x, y + 0.5)
    }
  }
}

export class Compass {
  private readonly target = document.createElement('div')
  private readonly ctx = document.createElement('canvas').getContext('2d')!
  private readonly basis = new Float64Array(9)
  private readonly native = typeof window !== 'undefined' && Boolean(window.__oipNative)
  private dpr = 0
  private hasBasis = false
  private dirty = true
  private lastRect?: Projection['rect']
  private lastPaint = -Infinity
  private pointer?: Point
  private down?: Point
  private pressed?: number
  private locked = false
  private dragging = false
  private old?: Point
  private shown = true

  constructor(container: HTMLElement, private nav: Navigation) {
    const el = this.target
    el.className = 'orbit-gizmo'
    Object.assign(el.style, {
      position: 'absolute', right: inset + 'px', top: inset + 'px', width: size + 'px', height: size + 'px',
      borderRadius: '50%', touchAction: 'none', userSelect: 'none', cursor: 'grab', zIndex: '2',
    })
    Object.assign(this.ctx.canvas.style, { width: '100%', height: '100%', pointerEvents: 'none' })
    el.append(this.ctx.canvas)
    container.appendChild(el)
    const point = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY })
    document.addEventListener('pointerlockchange', this.lockChanged)
    el.onpointerdown = e => {
      e.preventDefault()
      e.stopPropagation()
      if (e.button === 2 && this.down) this.nav.end(true)
      if (e.button !== 0 || this.down) return
      this.nav.begin('orbit', this.release)
      el.setPointerCapture(e.pointerId)
      this.pressed = e.pointerId
      this.down = this.old = point(e)
    }
    el.onpointermove = e => {
      e.stopPropagation()
      this.pointer = point(e)
      if (e.pointerId === this.pressed && this.down && this.old) {
        if (e.buttons & 2) return this.nav.end(true)
        if (!e.buttons) return this.nav.end()
        if (!this.dragging && gap(this.pointer, this.down) >= 4) {
          this.dragging = true
          this.dirty = true
          el.style.cursor = 'none'
          // Retain capture if the host refuses or lacks pointer lock.
          if (e.pointerType === 'mouse') el.requestPointerLock?.()?.catch?.(() => {})
        }
        if (this.dragging) {
          const dx = this.locked ? e.movementX : e.clientX - this.old.x
          const dy = this.locked ? e.movementY : e.clientY - this.old.y
          this.nav.drag(dx, dy, e.altKey)
          this.pointer = undefined
        }
        this.old = point(e)
      }
      if (!this.dragging) this.dirty = true
    }
    el.onpointerup = e => {
      if (e.pointerId !== this.pressed || e.button !== 0) return
      e.stopPropagation()
      const axis = !this.dragging && layoutAxes(this.nav.camera, point(e)).hit
      this.nav.end()
      if (axis) this.nav.clickAxis(axis.dir)
    }
    el.onpointercancel = e => { if (e.pointerId === this.pressed) this.nav.end() }
    el.onpointerleave = () => { this.pointer = undefined; this.dirty = true }
    el.oncontextmenu = e => { e.preventDefault(); e.stopPropagation() }
    el.onwheel = e => { this.nav.wheel(e); e.stopPropagation() }
  }

  private readonly release = () => {
    const el = this.target
    if (this.pressed !== undefined && el.hasPointerCapture(this.pressed)) el.releasePointerCapture(this.pressed)
    this.down = this.old = this.pressed = undefined
    this.dragging = this.locked = false
    if (document.pointerLockElement === el) document.exitPointerLock()
    el.style.cursor = 'grab'
    this.dirty = true
  }

  private readonly lockChanged = () => {
    const locked = document.pointerLockElement === this.target
    // Lock can arrive after a quick press has already ended.
    if (locked && !this.dragging) document.exitPointerLock()
    else if (!locked && this.locked) this.nav.end(true)
    else this.locked = locked
  }

  update(show: boolean, now = performance.now()) {
    if (this.shown !== show) {
      this.shown = show
      this.target.style.display = show ? '' : 'none'
      if (show) this.dirty = true
    }
    if (!show) return
    const dpr = Math.min(devicePixelRatio || 1, 2)
    if (dpr !== this.dpr) {
      this.dpr = dpr
      this.ctx.canvas.width = this.ctx.canvas.height = Math.round(size * dpr)
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      this.dirty = true
    }
    const p = this.nav.camera
    const basisChanged = !this.hasBasis || !sameBasis(this.basis, p)
    const rectChanged = !!this.pointer && (!this.lastRect || !sameRect(this.lastRect, p.rect))
    if (!this.dirty && !basisChanged && !rectChanged) return
    // On native, throttle pure-orientation repaints during active orbit so
    // the 2D canvas does not trigger a full-window CEF GPU copy every frame.
    if (!this.dirty && !rectChanged && this.native && now - this.lastPaint < nativeThrottleMs) return
    this.dirty = false
    this.hasBasis = true
    copyBasis(this.basis, p)
    this.lastRect = p.rect
    this.lastPaint = now
    const layout = layoutAxes(p, this.pointer)
    const cursor = this.dragging ? 'none' : layout.hit ? 'pointer' : 'grab'
    if (this.target.style.cursor !== cursor) this.target.style.cursor = cursor
    drawAxes(this.ctx, layout, this.dragging || !!this.pointer)
  }

  dispose() {
    if (this.down) this.nav.end()
    document.removeEventListener('pointerlockchange', this.lockChanged)
    this.target.remove()
  }
}
