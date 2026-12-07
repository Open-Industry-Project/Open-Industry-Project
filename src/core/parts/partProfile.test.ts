import { describe, expect, it } from 'vitest'
import { profileCamera, profilePoints, resolveProfile } from './partProfile'
import { validatePartPackage } from './partValidate'

// A rig link's laser profiler (partPackage.ts RigLink.profile): what loads, what it measures at a part's params, the
// one-pixel-high depth camera that draws it, and the points a drawn line becomes.

const prof = { fanDeg: 40, points: 640, rate: 30 }
const rig = (link: object, params: object = {}): object => ({
  id: 'acme.profiler',
  name: 'Profiler',
  format: 6,
  params,
  behavior: 'definePart({ step() {} })',
  geometry: { kind: 'rig', links: [{ name: 'laser', shape: { kind: 'frame' }, offset: [0, 0, 0], ...link }], joints: [] },
})
const fields = (link: object, params: object = {}): string[] => validatePartPackage(rig(link, params) as never).map((p) => p.field)

describe('a profile link', () => {
  it('loads with its three values, and with a range, noise and params', () => {
    expect(fields({ profile: prof })).toEqual([])
    expect(fields({ profile: { ...prof, near: 0.2, far: 1.5, noise: 0.0005, fanParam: 'fan', pointsParam: 'n', rateParam: 'hz', noiseParam: 'grain' } })).toEqual([])
  })

  it('refuses a value outside its limits, an empty param, and a camera on the same link', () => {
    expect(fields({ profile: 'line' })).toEqual(['geometry.links[0].profile'])
    expect(fields({ profile: { fanDeg: 150, points: 8, rate: 0, noise: 1, rateParam: '' } })).toEqual(['geometry.links[0].profile.fanDeg', 'geometry.links[0].profile.points', 'geometry.links[0].profile.rate', 'geometry.links[0].profile.noise', 'geometry.links[0].profile.rateParam'])
    expect(fields({ profile: prof, camera: { fovDeg: 60, width: 64, height: 64, fps: 5 } })).toEqual(['geometry.links[0].profile'])
  })

  it('takes a param over the declared value, clamped, and whole points', () => {
    const p = { ...prof, fanParam: 'fan', pointsParam: 'n' }
    expect(resolveProfile(p, {})).toEqual({ fanDeg: 40, points: 640, rate: 30, near: 0.05, far: 50, noise: 0 })
    expect(resolveProfile(p, { fan: 200, n: 100.4 })).toMatchObject({ fanDeg: 120, points: 100 })
  })

  it('is drawn by a depth camera one pixel high whose width spans the fan', () => {
    const c = profileCamera(resolveProfile(prof, {}))
    expect(c).toMatchObject({ width: 640, height: 1, fps: 30, depth: true })
    // the picture's width over its height at the vertical field of view gives the fan
    const halfV = (c.fovDeg * Math.PI) / 360
    expect((2 * Math.atan(Math.tan(halfV) * c.width) * 180) / Math.PI).toBeCloseTo(40, 6)
  })

  it('turns a line of distances into points across the fan, +X to the picture\'s left', () => {
    // a flat surface 1 m away, seen by 4 points over 90 degrees: the outer pixel centres are at tan = ±0.75
    const { x, z } = profilePoints([1000, 1000, 0, 1000], { fanDeg: 90 })
    expect(z).toEqual([1000, 1000, null, 1000])
    expect(x).toEqual([750, 250, null, -750])
  })
})
