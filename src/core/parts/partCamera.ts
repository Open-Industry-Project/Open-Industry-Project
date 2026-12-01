// A rig link's camera (RigLink.camera) at a part's params: the picture a client of the live link is sent.
// Shared by the validator (the limits), the render (what it draws) and the editor (what it lists).

import type { RigCamera } from './partPackage'

/** What a camera takes at one part's params. */
export interface CameraSpec {
  fovDeg: number
  width: number
  height: number
  fps: number
  near: number
  far: number
}

/** The range each value may take. A param outside it is clamped, a declared value outside it is a validation error. */
export const CAMERA_LIMITS = {
  fovDeg: [1, 170],
  width: [16, 4096],
  height: [16, 4096],
  fps: [0.1, 60],
} as const satisfies Record<string, readonly [number, number]>

export const CAMERA_NEAR = 0.05
export const CAMERA_FAR = 50

const clamp = (v: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, v))

/** `cam` at `params`: each `*Param` that names a finite number wins over the declared value, clamped to its limits. */
export function resolveCamera(cam: RigCamera, params: Readonly<Record<string, unknown>>): CameraSpec {
  const pick = (declared: number, param: string | undefined, limits: readonly [number, number]): number => {
    const v = param !== undefined ? params[param] : undefined
    return clamp(typeof v === 'number' && Number.isFinite(v) ? v : declared, limits)
  }
  const near = cam.near ?? CAMERA_NEAR
  return {
    fovDeg: pick(cam.fovDeg, cam.fovParam, CAMERA_LIMITS.fovDeg),
    // whole pixels
    width: Math.round(pick(cam.width, cam.widthParam, CAMERA_LIMITS.width)),
    height: Math.round(pick(cam.height, cam.heightParam, CAMERA_LIMITS.height)),
    fps: pick(cam.fps, cam.fpsParam, CAMERA_LIMITS.fps),
    near,
    far: Math.max(cam.far ?? CAMERA_FAR, near * 2),
  }
}

/** The id a client names a camera by: the part's id and the link's name, which a part keeps across saves. */
export const cameraId = (partId: string, link: string): string => `${partId}/${link}`
