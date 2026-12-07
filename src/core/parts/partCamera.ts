// A rig link's camera (RigLink.camera) at a part's params: the picture a client of the live link is sent.
// Shared by the validator (the limits), the render (what it draws) and the editor (what it lists).

import { clamp } from '../math'
import type { RigCamera } from './partPackage'

/** What a camera takes at one part's params. */
export interface CameraSpec {
  fovDeg: number
  width: number
  height: number
  fps: number
  near: number
  far: number
  /** each pixel is a distance in millimetres, not a colour (RigCamera.depth) */
  depth: boolean
  /** depth only: the spread of a measured distance, as a share of it */
  noise: number
}

/** The range each value may take. A param outside it is clamped, a declared value outside it is a validation error. */
export const CAMERA_LIMITS = {
  fovDeg: [1, 170],
  width: [16, 4096],
  height: [16, 4096],
  fps: [0.1, 60],
} as const satisfies Record<string, readonly [number, number]>

/** The param that may drive each value. */
export const CAMERA_PARAMS = {
  fovDeg: 'fovParam',
  width: 'widthParam',
  height: 'heightParam',
  fps: 'fpsParam',
} as const satisfies Record<keyof typeof CAMERA_LIMITS, keyof RigCamera>

export const CAMERA_NEAR = 0.05
export const CAMERA_FAR = 50
/** the furthest a camera may see, in metres */
export const CAMERA_FAR_MAX = CAMERA_FAR * 100
/** the most a depth camera's noise may be, as a share of the distance */
export const CAMERA_NOISE_MAX = 0.1
/** Every param name a camera may carry, with the type of param it must name. */
export const CAMERA_PARAM_TYPES = {
  ...(Object.fromEntries(Object.values(CAMERA_PARAMS).map((k) => [k, 'number'])) as Record<(typeof CAMERA_PARAMS)[keyof typeof CAMERA_PARAMS], 'number'>),
  depthParam: 'boolean',
  noiseParam: 'number',
} as const satisfies Partial<Record<keyof RigCamera, 'boolean' | 'number'>>

/** The value of `param` in `params` when it is a finite number, else `declared`, clamped to `lo`..`hi`. */
export function paramNumber(params: Readonly<Record<string, unknown>>, param: string | undefined, declared: number, lo: number, hi: number): number {
  const v = param !== undefined ? params[param] : undefined
  return clamp(typeof v === 'number' && Number.isFinite(v) ? v : declared, lo, hi)
}

/** `cam` at `params`: each `*Param` that names a finite number wins over the declared value, clamped to its limits. */
export function resolveCamera(cam: RigCamera, params: Readonly<Record<string, unknown>>): CameraSpec {
  const pick = (key: keyof typeof CAMERA_LIMITS): number => {
    const [lo, hi] = CAMERA_LIMITS[key]
    return paramNumber(params, cam[CAMERA_PARAMS[key]], cam[key], lo, hi)
  }
  const near = cam.near ?? CAMERA_NEAR
  const depth = cam.depthParam !== undefined ? params[cam.depthParam] : undefined
  return {
    fovDeg: pick('fovDeg'),
    // whole pixels
    width: Math.round(pick('width')),
    height: Math.round(pick('height')),
    fps: pick('fps'),
    near,
    far: Math.max(cam.far ?? CAMERA_FAR, near * 2),
    depth: typeof depth === 'boolean' ? depth : cam.depth === true,
    noise: paramNumber(params, cam.noiseParam, cam.noise ?? 0, 0, CAMERA_NOISE_MAX),
  }
}

/** A camera's focal length in pixels: a pinhole whose vertical field `fovDeg` spans `height` pixels. */
export const focalPx = (c: Pick<CameraSpec, 'fovDeg' | 'height'>): number => c.height / 2 / Math.tan((c.fovDeg * Math.PI) / 360)

/** The id a client names a camera by: the part's id and the link's name, which a part keeps across saves. */
export const cameraId = (partId: string, link: string): string => `${partId}/${link}`
