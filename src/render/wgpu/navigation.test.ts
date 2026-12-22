import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { minus } from '../../core/geometry/affine'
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
  finger('pointermove', 1, 100, 430)
  finger('pointermove', 2, 300, 430)
  const pinched = nav.camera
  expect(pinched.distance).toBeLessThan(before * 0.5)

  finger('pointerup', 2, 300, 430)
  finger('pointermove', 1, 101, 430)
  expect(nav.camera.distance).toBeCloseTo(pinched.distance, 6)
  expect(Math.hypot(...minus(nav.camera.target, pinched.target))).toBeLessThan(1e-6)
  // the finger still down orbits from there
  expect(Math.hypot(...minus(nav.camera.eye, pinched.eye))).toBeGreaterThan(0)
  finger('pointerup', 1, 101, 430)
})
