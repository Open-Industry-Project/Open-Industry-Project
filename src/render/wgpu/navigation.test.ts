import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dot, minus } from '../../core/geometry/affine'
import type { Queries } from '../scene/queries'
import { Navigation } from './navigation'

let canvas: EventTarget
let nav: Navigation

beforeEach(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { pointerLockElement: null }))
  canvas = Object.assign(new EventTarget(), {
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 800 }),
    hasPointerCapture: () => false,
    setPointerCapture() {},
    releasePointerCapture() {},
  })
  nav = new Navigation(canvas as HTMLCanvasElement, { cast: () => [], bounds: () => null } as unknown as Queries, () => {}, () => {})
})
afterEach(() => {
  nav.dispose()
  vi.unstubAllGlobals()
})

function finger(type: string, pointerId: number, clientX: number, clientY: number) {
  const e = Object.assign(new Event(type, { cancelable: true }),
    { pointerId, clientX, clientY, pointerType: 'touch', button: type === 'pointermove' ? -1 : 0, buttons: 1, altKey: false })
  const target = type === 'pointerup' ? window : canvas
  target.dispatchEvent(e)
}

it('keeps a pinch\'s zoom and pan when one finger lifts before the other', () => {
  const before = nav.camera.distance
  finger('pointerdown', 1, 180, 400)
  finger('pointerdown', 2, 220, 400)
  pairTo([150, 410], [250, 410])
  pairTo([60, 430], [340, 430])
  const pinched = nav.camera
  expect(pinched.distance).toBeLessThan(before * 0.5)

  finger('pointerup', 2, 340, 430)
  finger('pointermove', 1, 61, 430)
  expect(nav.camera.distance).toBeCloseTo(pinched.distance, 6)
  expect(Math.hypot(...minus(nav.camera.target, pinched.target))).toBeLessThan(0.1)
  finger('pointerup', 1, 61, 430)
})

/** Both fingers' events, then the frame that applies them. */
function pairTo(a: [number, number], b: [number, number]) {
  finger('pointermove', 1, ...a)
  finger('pointermove', 2, ...b)
  nav.tick(1 / 60)
}

function expectOnlyPanned(from: typeof nav.camera) {
  expect(nav.camera.distance).toBeCloseTo(from.distance, 6)
  expect(Math.hypot(...minus(nav.camera.forward, from.forward))).toBeLessThan(1e-6)
}

it('only pans when two fingers drag together, landing and lifting apart and drifting closer', () => {
  const before = nav.camera
  finger('pointerdown', 1, 100, 300)
  finger('pointermove', 1, 104, 304)
  finger('pointerdown', 2, 220, 300)
  // 40 px a frame: between the two fingers' events the gap changes by more than a pinch needs
  for (let i = 1; i <= 8; i++) pairTo([104 + i * 40, 304 + i * 10], [220 + i * 34, 300 + i * 10])
  expectOnlyPanned(before)
  finger('pointerup', 2, 492, 380)
  const lifted = nav.camera
  finger('pointermove', 1, 470, 420)
  expectOnlyPanned(before)
  expect(Math.hypot(...minus(nav.camera.target, lifted.target))).toBeGreaterThan(0)
  finger('pointerup', 1, 470, 420)
  expect(Math.hypot(...minus(nav.camera.target, before.target))).toBeGreaterThan(0.5)
})

it('still zooms when a pinch follows a long two-finger pan', () => {
  finger('pointerdown', 1, 100, 200)
  finger('pointerdown', 2, 200, 200)
  for (let y = 220; y <= 500; y += 20) pairTo([100, y], [200, y])
  const panned = nav.camera.distance
  for (let d = 10; d <= 80; d += 10) pairTo([100 - d, 500], [200 + d, 500])
  expect(nav.camera.distance).toBeLessThan(panned * 0.7)
})

it('orbits with one finger', () => {
  const before = nav.camera
  finger('pointerdown', 1, 100, 200)
  finger('pointermove', 1, 120, 200)
  finger('pointermove', 1, 180, 200)
  expect(nav.camera.distance).toBeCloseTo(before.distance, 6)
  expect(Math.hypot(...minus(nav.camera.forward, before.forward))).toBeGreaterThan(0.1)
})

/** How far the screen turned between two cameras, in radians. */
function screenTurn(a: typeof nav.camera, b: typeof nav.camera) {
  return Math.acos(Math.max(-1, Math.min(1, dot(a.right, b.right))))
}

it('turns the screen steadily while an orbit is held against straight down', () => {
  nav.setPose({ px: 13.7, py: 9.3, pz: -4.1, tx: 3.3, ty: 0.7, tz: -8.9 }, true)
  nav.begin()
  nav.drag(0, 2000, false)
  const step = 3 * 2 * Math.PI / 800
  for (let i = 0; i < 400; i++) {
    const before = nav.camera
    nav.drag(3, 1, false)
    expect(screenTurn(before, nav.camera)).toBeCloseTo(step, 4)
  }
})

it('starts an orbit from the top view without spinning the screen', () => {
  nav.snap([0, 1, 0])
  nav.tick(1)
  const top = nav.camera
  for (const dy of [1, -1]) {
    nav.begin()
    nav.drag(1, dy, false)
    expect(screenTurn(top, nav.camera)).toBeLessThan(0.02)
    nav.end(true)
  }
})
