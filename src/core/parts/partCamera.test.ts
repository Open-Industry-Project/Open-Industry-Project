import { describe, expect, it } from 'vitest'
import { cameraId, focalPx, resolveCamera } from './partCamera'
import { validatePartPackage } from './partValidate'

// A rig link's camera (partPackage.ts RigLink.camera): what loads, and the picture it takes at a part's params.

const cam = { fovDeg: 60, width: 640, height: 480, fps: 15 }
const rig = (camera: unknown, params: object = {}): object => ({
  id: 'acme.camera',
  name: 'Camera',
  format: 7,
  params,
  behavior: 'definePart({ step() {} })',
  geometry: { kind: 'rig', links: [{ name: 'lens', shape: { kind: 'frame' }, offset: [0, 0, 0], camera }], joints: [] },
})
const fields = (camera: unknown, params: object = {}): string[] => validatePartPackage(rig(camera, params) as never).map((p) => p.field)

describe('a camera link', () => {
  it('loads with its four values, and with near, far and a param for each', () => {
    expect(fields(cam)).toEqual([])
    expect(fields({ ...cam, near: 0.1, far: 20, fovParam: 'fov', widthParam: 'w', heightParam: 'h', fpsParam: 'rate' })).toEqual([])
  })

  it('refuses a value outside its limits, a far nearer than near, and an empty param name', () => {
    expect(fields('wide')).toEqual(['geometry.links[0].camera'])
    expect(fields({ ...cam, fovDeg: 180, width: 8, height: 1e6, fps: 0 })).toEqual(['geometry.links[0].camera.fovDeg', 'geometry.links[0].camera.width', 'geometry.links[0].camera.height', 'geometry.links[0].camera.fps'])
    expect(fields({ ...cam, near: 2, far: 1 })).toEqual(['geometry.links[0].camera.far'])
    expect(fields({ ...cam, fpsParam: '' })).toEqual(['geometry.links[0].camera.fpsParam'])
  })

  it('takes a param over the declared value, clamped to the limits, and whole pixels', () => {
    const c = { ...cam, fovParam: 'fov', widthParam: 'w', fpsParam: 'rate' }
    expect(resolveCamera(c, {})).toEqual({ fovDeg: 60, width: 640, height: 480, fps: 15, near: 0.05, far: 50, depth: false, noise: 0 })
    expect(resolveCamera(c, { fov: 30, w: 336.4, rate: 500 })).toEqual({ fovDeg: 30, width: 336, height: 480, fps: 60, near: 0.05, far: 50, depth: false, noise: 0 })
    expect(resolveCamera(c, { fov: 'wide', w: Number.NaN })).toMatchObject({ fovDeg: 60, width: 640 })
  })

  it('resolves and validates depth mode and noise from fields or params', () => {
    expect(fields({ ...cam, depth: true, noise: 0.002, depthParam: 'tof', noiseParam: 'grain' }, { tof: { type: 'boolean', default: true }, grain: { type: 'number', default: 0 } })).toEqual([])
    expect(fields({ ...cam, depth: 'yes', noise: 0.5, depthParam: '', noiseParam: '' })).toEqual([
      'geometry.links[0].camera.depth',
      'geometry.links[0].camera.noise',
      'geometry.links[0].camera.depthParam',
      'geometry.links[0].camera.noiseParam',
    ])
    expect(resolveCamera({ ...cam, depth: true, noise: 0.002 }, {})).toMatchObject({ depth: true, noise: 0.002 })
    const c = { ...cam, depthParam: 'tof', noiseParam: 'grain' }
    expect(resolveCamera(c, { tof: true, grain: 1 })).toMatchObject({ depth: true, noise: 0.1 })
    expect(resolveCamera({ ...c, depth: true, noise: 0.005 }, { tof: false, grain: 'x' })).toMatchObject({ depth: false, noise: 0.005 })
  })

  it('computes pinhole focal length in pixels from vertical fov and height', () => {
    expect(focalPx({ fovDeg: 60, height: 480 })).toBeCloseTo(240 / Math.tan(Math.PI / 6), 6)
    expect(focalPx({ fovDeg: 90, height: 480 })).toBeCloseTo(240, 6)
  })

  it('is named by its part and its link', () => {
    expect(cameraId('part-7', 'lens')).toBe('part-7/lens')
  })
})
