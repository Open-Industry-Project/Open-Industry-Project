import { describe, expect, it } from 'vitest'
import { dot, minus, plus, times } from '../../core/geometry/affine'
import { DEFAULT_CAMERA_POSE, type ProjectionMode } from '../api'
import { orthographic, Projection, poseOf, rayPlane, sunlight } from './projection'

describe('viewport coordinate agreement', () => {
  it('keeps close-ups visible and respects explicit clipping planes', () => {
    const pose = poseOf([0, 0, 0.08], [0, 0, 0])
    const rect = { width: 640, height: 480, left: 0, top: 0 }
    const close = new Projection(pose, 'perspective', rect)
    expect(close.project([0, 0, 0.02]).visible).toBe(true)
    expect(new Projection(pose, 'perspective', rect, 50, undefined, 0.1).project([0, 0, 0.02]).visible).toBe(false)
    expect(new Projection(DEFAULT_CAMERA_POSE, 'perspective', rect).near).toBe(0.1)
  })

  it('keeps the far limit fixed while inspecting a part in a large hall', () => {
    const rect = { width: 640, height: 480, left: 0, top: 0 }
    const eye: [number, number, number] = [1000, 5, 300]
    for (const degrees of [0, 13, 36, 59, 90, 142, 243, 314]) {
      const a = degrees * Math.PI / 180
      const look = plus(eye, [0.01 * Math.cos(a), 0, 0.01 * Math.sin(a)])
      const cam = new Projection(poseOf(eye, look), 'perspective', rect)
      expect(cam.near).toBe(0.001)
      const m = cam.matrix
      // Solve clip Z = 0 along the sightline using the matrix sent to the GPU.
      const normal: [number, number, number] = [m[2]!, m[6]!, m[10]!]
      const distance = -(dot(normal, eye) + m[14]!) / dot(normal, cam.forward)
      expect(distance).toBeCloseTo(cam.far, 2)
    }
  })

  it('places near geometry first in previews and keeps forward depth for sunlight', () => {
    const m = orthographic(8, 6, .01, 60)
    const depth = (d: number) => m[14]! - d * m[10]!
    expect(depth(.01)).toBeCloseTo(1, 6)
    expect(depth(60)).toBeCloseTo(0, 6)
    const shadow = sunlight([0, 0, 0], 15)
    // A point above the origin is closer to the overhead light.
    expect(shadow[6]!).toBeLessThan(0)
  })

  it.each(['perspective', 'orthographic'] as const)('maps the %s near and far planes to 1 and 0', mode => {
    const rect = { width: 640, height: 480, left: 0, top: 0 }
    const cam = new Projection(poseOf([0, 0, 0], [0, 0, -1]), mode, rect, 50, undefined, 0.01, 500)
    const m = cam.matrix
    const depth = (d: number) => (m[14]! - d * m[10]!) / (m[15]! - d * m[11]!)
    expect(depth(cam.near)).toBeCloseTo(1, 6)
    expect(depth(cam.far)).toBeCloseTo(0, 6)
  })

  for (const mode of ['perspective', 'orthographic'] as const) {
    for (const pose of [DEFAULT_CAMERA_POSE, poseOf([0, 12, 0], [0, 0, 0]), poseOf([3, 1, -1], [0, 2, -1])]) {
      it(mode + ' from ' + [pose.px, pose.py, pose.pz].join(','), () => {
        for (const rect of [{ width: 960, height: 540, left: 0, top: 0 }, { width: 720, height: 900, left: 371, top: 114 }]) {
          const camera = new Projection(pose, mode, rect)
          for (let i = 0; i <= 10; i++) {
            const x = rect.left + rect.width * (0.1 + 0.08 * i), y = rect.top + rect.height * (0.2 + 0.06 * i)
            const ray = camera.ray(x, y)
            const point = plus(ray.origin, times(ray.direction, 5.5))
            const screen = camera.project(point)
            expect(screen.x).toBeCloseTo(x, 9)
            expect(screen.y).toBeCloseTo(y, 9)
            expect(screen.visible).toBe(true)
            const m = camera.matrix
            const clip = (k: number) => m[k]! * point[0] + m[k + 4]! * point[1] + m[k + 8]! * point[2] + m[k + 12]!
            expect(clip(0) / clip(3)).toBeCloseTo((x - rect.left) / rect.width * 2 - 1, 5)
            expect(clip(1) / clip(3)).toBeCloseTo(1 - (y - rect.top) / rect.height * 2, 5)
            expect(clip(2) / clip(3)).toBeGreaterThan(0)
            expect(clip(2) / clip(3)).toBeLessThan(1)
            const plane = rayPlane(ray, camera.target, camera.forward)!
            expect(dot(minus(plane, camera.target), camera.forward)).toBeCloseTo(0, 9)
          }
        }
      })
    }
  }
})

describe('editor projection', () => {
  const rect = { left: 210, top: 40, width: 1600, height: 900 }
  const camera = (mode: ProjectionMode, height = 10) =>
    new Projection(poseOf([0, height, 0], [0, 0, 0]), mode, rect, 50, undefined, 0.1, 200)
  const halfHeight = 10 * Math.tan(50 * Math.PI / 360)

  it('selects the projection in both the camera and the GPU matrix', () => {
    for (const mode of ['perspective', 'orthographic', 'perspective'] as const) {
      const cam = camera(mode)
      expect(cam.ortho).toBe(mode === 'orthographic')
      expect(cam.matrix[7]).toBe(mode === 'orthographic' ? 0 : -1)
      expect(cam.matrix[15]).toBe(mode === 'orthographic' ? 1 : 10)
    }
  })

  it('keeps framing at the focus plane across a toggle', () => {
    const a = camera('perspective').project([2, 0, 1])
    const b = camera('orthographic').project([2, 0, 1])
    expect(b.x).toBeCloseTo(a.x, 8)
    expect(b.y).toBeCloseTo(a.y, 8)
  })

  it('derives orthographic bounds from focus distance and aspect', () => {
    for (const h of [10, 5]) {
      const cam = camera('orthographic', h)
      const half = halfHeight * h / 10
      expect(cam.project([0, 0, -half]).y).toBeCloseTo(rect.top, 8)
      expect(cam.project([0, 0, half]).y).toBeCloseTo(rect.top + rect.height, 8)
      expect(cam.project([half * 16 / 9, 0, 0]).x).toBeCloseTo(rect.left + rect.width, 8)
    }
  })

  it('casts parallel rays with distinct origins in orthographic mode', () => {
    const cam = camera('orthographic')
    const a = cam.ray(rect.left + 400, rect.top + 450)
    const b = cam.ray(rect.left + 1200, rect.top + 450)
    expect(a.direction).toEqual(b.direction)
    expect(a.direction[1]).toBe(-1)
    expect(Math.hypot(...minus(a.origin, b.origin))).toBeCloseTo(halfHeight * 16 / 9, 8)
  })

  it('scales perspective handles by depth', () => {
    const cam = camera('perspective')
    expect(cam.metres(1)).toBeCloseTo(halfHeight * 2 / rect.height, 10)
    expect(cam.metres(1, [3, 5, 0])).toBeCloseTo(halfHeight / rect.height, 10)
  })

  it('keeps handle size independent of depth in orthographic mode', () => {
    const cam = camera('orthographic')
    for (const y of [7, -50]) expect(cam.metres(1, [2, y, -1])).toBeCloseTo(halfHeight * 2 / rect.height, 10)
  })
})
