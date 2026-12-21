import { corners, dot, ident, minus, plus, times, unit } from '../../core/geometry/affine'
import { poseOf, Projection, rayPlane, type Pose, type Ray } from '../scene/projection'
import { wheelZoomLog, zoomAt } from '../scene/wheel'
import type { SceneCapture } from './format'

type View = 'home' | 'top'
type Point = { x: number; y: number }
type Hit = { id: string | null; distance: number }
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

/** Fit the projected corners, including the extra space the near end of a long line occupies. */
function fit({ min, max }: SceneCapture['bounds'], rect: DOMRect, view: View, home?: Pose) {
  const center = times(plus(min, max), 0.5)
  const longX = max[0] - min[0] >= max[2] - min[2]
  const overhead = view === 'top'
  if (home && !overhead) {
    const custom = new Projection(home, 'perspective', rect)
    // Preserve the authored subject on narrow embeds. The whole warehouse fits in Top view.
    const distance = custom.distance * Math.max(1, rect.height / rect.width)
    const eye = minus(custom.target, times(custom.forward, distance))
    return new Projection(poseOf(eye, custom.target), 'perspective', rect)
  }
  const axis = unit(overhead ? [0, 1, 0] : longX ? [-0.48, 0.78, 1] : [-1, 0.78, 0.48])
  const mode = overhead ? 'orthographic' : 'perspective'
  const basis = new Projection(poseOf(plus(center, axis), center), mode, rect)
  let d = 0.5
  for (const corner of corners(ident(), min, max)) {
    const v = minus(corner, center)
    const width = Math.abs(dot(v, basis.right)) * rect.height / rect.width
    const size = Math.max(width, Math.abs(dot(v, basis.up)))
    d = Math.max(d, size / (0.85 * basis.tan) + (overhead ? 0 : dot(v, axis)))
  }
  return new Projection(poseOf(plus(center, times(axis, d)), center), mode, rect)
}

export function bindCamera(
  canvas: HTMLCanvasElement, bounds: SceneCapture['bounds'], signal: AbortSignal,
  hit: (ray: Ray) => Hit | null, pick: (id: string | null) => void, redraw: () => void, home?: Pose,
) {
  let preset: View | null = 'home'
  const rect = () => {
    const r = canvas.getBoundingClientRect()
    return new DOMRect(r.left, r.top, r.width || 1, r.height || 1)
  }
  let camera = fit(bounds, rect(), preset, home)
  const pointers = new Map<number, Point>()
  let tap: Point | undefined
  let pan = false

  function translate(dx: number, dy: number) {
    const by = plus(times(camera.right, -camera.metres(dx)), times(camera.up, camera.metres(dy)))
    camera = new Projection(poseOf(plus(camera.eye, by), plus(camera.target, by)),
      camera.ortho ? 'orthographic' : 'perspective', camera.rect)
  }

  function orbit(dx: number, dy: number) {
    const speed = Math.PI / camera.rect.height
    const dir = times(camera.forward, -1)
    const yaw = (camera.ortho ? 0 : Math.atan2(dir[0], dir[2])) - dx * speed
    const pitch = Math.max(0.04, Math.min(Math.PI / 2 - 0.001, Math.asin(dir[1]) + dy * speed))
    const radius = camera.distance * Math.cos(pitch)
    const eye = plus(camera.target, [radius * Math.sin(yaw), camera.distance * Math.sin(pitch), radius * Math.cos(yaw)])
    camera = new Projection(poseOf(eye, camera.target), 'perspective', camera.rect)
  }

  function zoom(x: number, y: number, amount: number) {
    const ray = camera.ray(x, y)
    const surface = hit(ray)
    const pivot = surface ? plus(ray.origin, times(ray.direction, surface.distance))
      : rayPlane(ray, camera.target, camera.forward) ?? camera.target
    const { eye, target } = zoomAt(camera.eye, camera.target, pivot, amount,
      { orthographic: camera.ortho, maxDistance: 1000 })
    camera = new Projection(poseOf(eye, target), camera.ortho ? 'orthographic' : 'perspective', camera.rect)
  }

  canvas.addEventListener('wheel', e => {
    e.preventDefault()
    preset = null
    zoom(e.clientX, e.clientY, wheelZoomLog(e))
    redraw()
  }, { signal, passive: false })
  canvas.addEventListener('contextmenu', e => e.preventDefault(), { signal })
  canvas.addEventListener('pointerdown', e => {
    if (e.button > 2 || pointers.size >= 2) return
    canvas.setPointerCapture(e.pointerId)
    const point = { x: e.clientX, y: e.clientY }
    pointers.set(e.pointerId, point)
    pan = e.button !== 0 || e.shiftKey
    tap = !pan && pointers.size === 1 ? point : undefined
  }, { signal })
  canvas.addEventListener('pointermove', e => {
    const last = pointers.get(e.pointerId)
    if (!last) return
    const next = { x: e.clientX, y: e.clientY }
    if (tap && distance(tap, next) < 4) return
    tap = undefined
    preset = null
    const dx = next.x - last.x, dy = next.y - last.y
    if (pointers.size === 2) {
      const other = [...pointers.values()].find(point => point !== last)!
      const scale = Math.max(1, distance(last, other)) / Math.max(1, distance(next, other))
      zoom((last.x + other.x) / 2, (last.y + other.y) / 2, Math.log(scale))
      translate(dx / 2, dy / 2)
    } else if (pan) translate(dx, dy)
    else orbit(dx, dy)
    pointers.set(e.pointerId, next)
    redraw()
  }, { signal })
  canvas.addEventListener('pointerup', e => {
    if (!pointers.delete(e.pointerId)) return
    if (tap) pick(hit(camera.ray(e.clientX, e.clientY))?.id ?? null)
    tap = undefined
  }, { signal })
  canvas.addEventListener('lostpointercapture', e => {
    if (pointers.delete(e.pointerId)) tap = undefined
  }, { signal })

  return {
    get projection() { return camera },
    setView(view: View) {
      preset = view
      camera = fit(bounds, rect(), view, home)
      redraw()
    },
    resize() {
      camera = preset ? fit(bounds, rect(), preset, home)
        : new Projection(camera.pose, camera.ortho ? 'orthographic' : 'perspective', rect())
    },
  }
}
