import { minus, plus, times } from '../../core/geometry/affine'
import type { Vec3 } from '../../core/rig/rigPose'
import { formatLength, formatSpeed, METRIC_DISPLAY } from '../../core/units'
import { Grip } from '../scene/grip'
import type { Factory } from '../scene/factory'
import { Ink, rgba, type Point } from '../scene/ink'
import type { Target } from '../scene/piece'
import type { Projection } from '../scene/projection'
import { Resize } from '../scene/resize'
import { Robot } from '../scene/robot'
import type { SceneTable } from '../scene/table'
import { Transform } from '../scene/transform'
import { Compass } from './compass'
import type { Navigation } from './navigation'

const tint = [0xf53352, 0x87d603, 0x298cf5]
const mid = (a: Vec3, b: Vec3) => times(plus(a, b), 0.5)
const rulerColor = 0xd3c57c

class Labels {
  private readonly slots: HTMLDivElement[] = []
  private count = 0
  constructor(private readonly container: HTMLElement) {}

  label(p: Projection, at: Point, text: string, color = 0xd6f5dc, offset?: number) {
    const i = this.count++
    let el = this.slots[i]
    if (!el) {
      el = document.createElement('div')
      Object.assign(el.style, {
        position: 'absolute', zIndex: '2', pointerEvents: 'none', whiteSpace: 'pre',
        font: '12px ui-monospace, Consolas, monospace', textAlign: 'center', background: 'rgba(0,0,0,.6)',
        padding: '2px 6px', borderRadius: '3px',
      })
      this.container.appendChild(el)
      this.slots.push(el)
    }
    if (el.textContent !== text) el.textContent = text
    el.style.color = '#' + color.toString(16).padStart(6, '0')
    // Joint and transform readouts sit beside the handle. Ruler labels centre on their segment.
    el.style.transform = offset === undefined ? '' : 'translate(-50%,-100%)'
    el.style.left = Math.round(at.x - p.rect.left + (offset === undefined ? 18 : 0)) + 'px'
    el.style.top = Math.round(at.y - p.rect.top + (offset ?? -28)) + 'px'
    el.style.display = ''
  }

  done() {
    for (let i = this.count; i < this.slots.length; i++) this.slots[i]!.style.display = 'none'
    this.count = 0
  }

  dispose() { for (const el of this.slots) el.remove() }
}

export class Annotations {
  readonly transform = new Transform()
  readonly resize = new Resize()
  readonly grip: Grip
  readonly robot: Robot
  private readonly ink = new Ink()
  private readonly compass: Compass
  private readonly labels: Labels
  private readonly controller = new AbortController()
  private readonly flashes: { at: Vec3; start: number }[] = []
  private speed?: { value: number; until: number }
  private shift = false
  private last?: Projection
  private wasVisible = false
  private dirty = true
  private gizmoRange: readonly [number, number] = [0, 0]
  units = METRIC_DISPLAY
  ruler?: { a: Vec3; b: Vec3 }
  text: string | null = null
  angle: number | null = null

  constructor(
    container: HTMLElement, private nav: Navigation, factory: Factory, table: SceneTable<Target>,
    private presenting: () => boolean,
  ) {
    this.compass = new Compass(container, nav)
    this.labels = new Labels(container)
    this.grip = new Grip(factory, table, this.invalidate)
    this.robot = new Robot(id => factory.machines.get(id))
    const key = (e: KeyboardEvent) => {
      if (this.shift === e.shiftKey) return
      this.shift = e.shiftKey
      if (this.ruler) this.invalidate()
    }
    const { signal } = this.controller
    window.addEventListener('keydown', key, { signal })
    window.addEventListener('keyup', key, { signal })
  }

  readonly invalidate = () => { this.dirty = true }
  get transformRange(): readonly [number, number] { return this.gizmoRange }
  flash(at: Vec3) { this.flashes.push({ at, start: performance.now() }); this.invalidate() }
  flySpeed(value: number) { this.speed = { value, until: performance.now() + 1300 }; this.invalidate() }

  private rulerMarks(p: Projection, a: Vec3, b: Vec3) {
    const d = minus(b, a), length = Math.hypot(...d)
    const midPoint = p.project(mid(a, b))
    const segment = rgba(rulerColor)
    this.ink.segment(p, a, b, 1, segment)
    let text = formatLength(length < 0.001 ? 0 : length, this.units)
    if (this.shift && length > 0) {
      const horizontal = Math.hypot(d[0], d[2])
      const angle = Math.atan2(Math.abs(d[1]), horizontal) * 180 / Math.PI
      const bearing = (Math.atan2(d[2], d[0]) * 180 / Math.PI + 360) % 360
      text += '\n' + angle.toFixed(1) + '° incline'
      if (horizontal > 0.001) text += '\n' + bearing.toFixed(1) + '° plan'
      const bracket = d.filter(v => Math.abs(v) >= 0.001).length > 1
      const start: Vec3 = [...a]
      for (let i = 0; i < 3; i++) {
        if (Math.abs(d[i]!) < 0.001) continue
        const end: Vec3 = [...start]
        end[i] = b[i]!
        const at = p.project(mid(start, end))
        if (bracket) this.ink.segment(p, start, end, 1, rgba(tint[i]!))
        if (at.visible) this.labels.label(p, at, 'XYZ'[i]! + ': ' + formatLength(Math.abs(d[i]!), this.units), tint[i], 20)
        start[i] = end[i]!
      }
    }
    for (const point of [a, b]) {
      const end = p.project(point)
      if (end.visible) this.ink.disc(end, 6, segment)
    }
    if (midPoint.visible) this.labels.label(p, midPoint, text, 0xffe600, -16)
  }

  draw(viewer: { overlay(vertices: Uint32Array): void }, now: number) {
    const p = this.nav.camera
    const visible = !this.presenting() && !this.nav.pilot
    this.compass.update(visible, now)
    if (!this.dirty && this.last === p && this.wasVisible === visible) return
    this.last = p
    this.wasVisible = visible
    this.dirty = false
    const ink = this.ink
    ink.begin(p)
    let gizmoStart = 0, gizmoEnd = 0
    if (visible) {
      this.grip.draw(ink, p)
      gizmoStart = ink.vertices.length
      this.transform.layout(p, ink)
      gizmoEnd = ink.vertices.length
      this.resize.show(p, ink)
      this.robot.show(p, ink, undefined, (text, at) => this.labels.label(p, at, text))
      if (this.ruler) this.rulerMarks(p, this.ruler.a, this.ruler.b)
      for (let i = this.flashes.length - 1; i >= 0; i--) {
        const f = this.flashes[i]!
        const t = Math.max(0, (now - f.start) / 500)
        if (t >= 1) this.flashes.splice(i, 1)
        else {
          this.ink.disc(p.project(f.at), 8 + t * 25, rgba(0x66e0ff, 1 - t), { stroke: 3 })
          this.dirty = true
        }
      }
      const text = this.text ?? (this.angle !== null ? (this.angle * 180 / Math.PI).toFixed(1) + '°' : null)
      if (text) {
        const c = p.project(this.transform.state?.center ?? p.target)
        if (c.visible) this.labels.label(p, c, text)
      }
      if (this.speed && this.speed.until > now) {
        this.labels.label(p, { x: p.rect.left + p.rect.width / 2, y: p.rect.top + p.rect.height }, formatSpeed(this.speed.value, this.units), 0xd6f5dc, -48)
        this.dirty = true
      }
    }
    this.gizmoRange = [gizmoStart, gizmoEnd]
    this.labels.done()
    viewer.overlay(ink.vertices)
  }

  dispose() {
    this.controller.abort()
    this.compass.dispose()
    this.labels.dispose()
    this.grip.clear()
  }
}
