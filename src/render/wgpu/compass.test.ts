import { afterEach, expect, it, vi } from 'vitest'
import type { Projection } from '../scene/projection'
import type { Navigation } from './navigation'
import { Compass } from './compass'

function makeDom() {
  const clearRect = vi.fn()
  const ctx = {
    canvas: { width: 0, height: 0, style: {} as Record<string, string> },
    setTransform: vi.fn(),
    clearRect,
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    font: '',
    textAlign: '',
    textBaseline: '',
    lineWidth: 0,
    fillStyle: '',
    strokeStyle: '',
  }
  const makeEl = (tag: string) => ({
    tag,
    className: '',
    style: {} as Record<string, string>,
    children: [] as unknown[],
    append(child: unknown) { this.children.push(child) },
    appendChild(child: unknown) { this.children.push(child) },
    remove() {},
    getContext: tag === 'canvas' ? () => ctx : undefined,
    hasPointerCapture: () => false,
    setPointerCapture() {},
    releasePointerCapture() {},
  })
  const container = makeEl('div')
  const doc = {
    createElement: (tag: string) => makeEl(tag),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    pointerLockElement: null,
    exitPointerLock: vi.fn(),
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('devicePixelRatio', 1)
  return { container: container as unknown as HTMLElement, clearRect }
}

function projection(yaw: number, eyeX = 0): Projection {
  const c = Math.cos(yaw), s = Math.sin(yaw)
  return {
    rect: { left: 0, top: 0, width: 800, height: 600 },
    eye: [eyeX, 2, 5],
    target: [eyeX, 0, 0],
    forward: [-s, 0, -c],
    right: [c, 0, -s],
    up: [0, 1, 0],
    ortho: false,
    distance: 5,
    matrix: new Float32Array(16),
  } as unknown as Projection
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('skips canvas repaints when only camera translation changes', () => {
  const { container, clearRect } = makeDom()
  vi.stubGlobal('window', {})
  const nav = { camera: projection(0, 0) } as Navigation
  const compass = new Compass(container, nav)

  compass.update(true, 100)
  expect(clearRect).toHaveBeenCalledTimes(1)

  // Panning / following produces a new Projection with identical orientation basis.
  nav.camera = projection(0, 4.5)
  compass.update(true, 116)
  nav.camera = projection(0, 9.0)
  compass.update(true, 132)
  expect(clearRect).toHaveBeenCalledTimes(1)

  // Rotating updates the canvas.
  nav.camera = projection(0.25, 9.0)
  compass.update(true, 148)
  expect(clearRect).toHaveBeenCalledTimes(2)
  compass.dispose()
})

it('throttles pure-orientation repaints on native and paints the settled angle', () => {
  const { container, clearRect } = makeDom()
  vi.stubGlobal('window', { __oipNative: { token: 'test' } })
  const nav = { camera: projection(0) } as Navigation
  const compass = new Compass(container, nav)

  compass.update(true, 100)
  expect(clearRect).toHaveBeenCalledTimes(1)

  // Active orbit inside the 33 ms window defers the repaint.
  nav.camera = projection(0.2)
  compass.update(true, 116)
  expect(clearRect).toHaveBeenCalledTimes(1)

  // Once the throttle window passes, the settled final orientation paints once.
  compass.update(true, 134)
  expect(clearRect).toHaveBeenCalledTimes(2)

  // Subsequent frames at the same settled orientation do not repaint.
  compass.update(true, 180)
  expect(clearRect).toHaveBeenCalledTimes(2)
  compass.dispose()
})
