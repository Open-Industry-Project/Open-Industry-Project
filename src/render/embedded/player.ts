import init, { Viewer } from '../../../engine/renderer/web/oip_webgl.js'
import { minus, plus, times } from '../../core/geometry/affine'
import { rgba } from '../scene/ink'
import { sunlight, type Pose, type Ray } from '../scene/projection'
import { bindCamera } from './camera'
import { createCutaway } from './cutaway'
import type { SceneCapture } from './format'
import { createPlayback } from './playback'
import { REPLAY_QUALITY, replayPixelRatio } from './quality'

/** Replay captured renderer rows without loading the scene compiler or executing project code. */
export async function createPlayer(
  canvas: HTMLCanvasElement, data: SceneCapture, onSelect: (id: string | null) => void, home?: Pose,
) {
  // Vite inlines the URL in the generated binding. Passing another URL embeds the Wasm twice.
  await init()
  const { shadowSize, reflections } = REPLAY_QUALITY
  const viewer = await Viewer.create(canvas, data.opening, undefined, undefined, shadowSize, reflections, false)
  const cutaway = createCutaway(viewer, data.warehouse)
  const cleanup = new AbortController()
  const { signal } = cleanup
  const { frames, bounds, partIds } = data
  const advance = createPlayback(frames, partIds.length, viewer)
  let ready = false
  let pending = 0
  const originalTouch = canvas.style.touchAction
  const observer = new ResizeObserver(resize)

  function paint() {
    cancelAnimationFrame(pending)
    pending = 0
    if (signal.aborted) return
    cutaway(camera.projection)
    viewer.draw(camera.projection.matrix, true, true)
  }

  function redraw() {
    if (!pending && !signal.aborted) pending = requestAnimationFrame(paint)
  }

  function resize() {
    if (signal.aborted) return
    camera.resize()
    const { width, height } = camera.projection.rect
    const ratio = replayPixelRatio(width, height, devicePixelRatio)
    const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
      viewer.resize(w, h)
    }
    // Resizing clears the canvas. Present in the same paint, even when paused.
    if (ready) paint()
  }

  function hit(ray: Ray) {
    const hits = viewer.ray(...ray.origin, ...ray.direction)
    for (let i = 0; i < hits.length; i += 5) {
      const id = partIds[hits[i]!]
      if (id) return { id, distance: hits[i + 1]! }
    }
    return null
  }

  function select(id: string | null) {
    const pairs: number[] = []
    if (id) {
      const color = rgba(0x52daff)
      for (let i = 0; i < partIds.length; i++) if (partIds[i] === id) pairs.push(i, color)
    }
    viewer.highlight(Uint32Array.from(pairs))
    redraw()
  }

  function draw(seconds: number) {
    if (signal.aborted) return
    advance(seconds)
    ready = true
    paint()
  }

  function dispose() {
    if (signal.aborted) return
    cleanup.abort()
    observer.disconnect()
    cancelAnimationFrame(pending)
    canvas.style.touchAction = originalTouch
    viewer.free()
  }

  const camera = bindCamera(canvas, bounds, signal, hit, id => { select(id); onSelect(id) }, redraw, home)
  try {
    // Upload the atlas first. Geometry can only refer to resident texture pages.
    for (const { size, layer, data: pixels } of data.textures) viewer.texture_layer(size, layer, pixels)
    viewer.geometry(data.geometry, true, data.pages)
    viewer.set_environment(1, 0x9fb1c4)
    const center = times(plus(bounds.min, bounds.max), 0.5)
    viewer.sunlight(sunlight(center, Math.max(4, 0.6 * Math.hypot(...minus(bounds.max, bounds.min)))))
    canvas.style.touchAction = 'none'
    observer.observe(canvas)
    resize()
    draw(0)
    return {
      draw, select, dispose,
      reset: () => camera.setView('home'),
      setView: camera.setView,
      get isTop() { return camera.projection.ortho },
    }
  } catch (error) {
    dispose()
    throw error
  }
}
