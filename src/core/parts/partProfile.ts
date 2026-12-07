// A rig link's laser profiler (RigLink.profile) at a part's params: the line of distances a client of the live link
// is sent. The render draws it as a depth camera one pixel high whose width spans the fan (profileCamera), so a
// profile sees every surface a picture shows. Shared by the validator, the render and the editor.

import { CAMERA_FAR, CAMERA_NEAR, CAMERA_NOISE_MAX, paramNumber, type CameraSpec } from './partCamera'
import type { RigProfile } from './partPackage'

/** What a profiler measures at one part's params. */
export interface ProfileSpec {
  fanDeg: number
  points: number
  rate: number
  near: number
  far: number
  noise: number
}

/** The range each value may take, as for a camera's (CAMERA_LIMITS). */
export const PROFILE_LIMITS = {
  fanDeg: [1, 120],
  points: [16, 4096],
  rate: [0.1, 60],
} as const satisfies Record<string, readonly [number, number]>

/** The `number` param that may drive each value. */
export const PROFILE_PARAMS = {
  fanDeg: 'fanParam',
  points: 'pointsParam',
  rate: 'rateParam',
  noise: 'noiseParam',
} as const satisfies Record<keyof typeof PROFILE_LIMITS | 'noise', keyof RigProfile>

/** Every param name a profiler may carry, each naming a `number` param. */
export const PROFILE_PARAM_TYPES = Object.fromEntries(Object.values(PROFILE_PARAMS).map((k) => [k, 'number'])) as Record<(typeof PROFILE_PARAMS)[keyof typeof PROFILE_PARAMS], 'number'>

/** `p` at `params`: each `*Param` that names a finite number wins over the declared value, clamped to its limits. */
export function resolveProfile(p: RigProfile, params: Readonly<Record<string, unknown>>): ProfileSpec {
  const near = p.near ?? CAMERA_NEAR
  return {
    fanDeg: paramNumber(params, p.fanParam, p.fanDeg, ...PROFILE_LIMITS.fanDeg),
    // whole points
    points: Math.round(paramNumber(params, p.pointsParam, p.points, ...PROFILE_LIMITS.points)),
    rate: paramNumber(params, p.rateParam, p.rate, ...PROFILE_LIMITS.rate),
    near,
    far: Math.max(p.far ?? CAMERA_FAR, near * 2),
    noise: paramNumber(params, p.noiseParam, p.noise ?? 0, 0, CAMERA_NOISE_MAX),
  }
}

/** The depth camera that draws a profile: `points` pixels across the fan, one high, its pixels' centres on the laser
 *  plane (the link's local XZ plane). */
export function profileCamera(s: ProfileSpec): CameraSpec {
  const halfTan = Math.tan((s.fanDeg * Math.PI) / 360)
  return { fovDeg: (2 * Math.atan(halfTan / s.points) * 180) / Math.PI, width: s.points, height: 1, fps: s.rate, near: s.near, far: s.far, depth: true, noise: s.noise }
}

/**
 * One drawn line of distances (millimetres along the link's +Z, 0 for no return) as profile points in the link's
 * frame: `x` across the fan along the link's +X, `z` out along +Z, both millimetres, null where nothing returned.
 */
export function profilePoints(mm: ArrayLike<number>, s: Pick<ProfileSpec, 'fanDeg'>): { x: (number | null)[]; z: (number | null)[] } {
  const n = mm.length
  const f = n / 2 / Math.tan((s.fanDeg * Math.PI) / 360)
  const c = n / 2 - 0.5
  const x: (number | null)[] = []
  const z: (number | null)[] = []
  for (let u = 0; u < n; u++) {
    const d = mm[u]!
    // the picture's right is the link's -X: a camera looking along +Z with +Y up
    x.push(d ? Math.round((-(u - c) * d) / f * 10) / 10 : null)
    z.push(d || null)
  }
  return { x, z }
}
