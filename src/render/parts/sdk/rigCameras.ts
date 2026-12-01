// Camera and profiler links of a rig (RigLink.camera and RigLink.profile, buildRig in rig.ts). Each link's group
// carries what its camera takes at the part's params, as `userData[CAMERA_MARK]` (a profiler: the one-pixel-high
// depth camera that draws its line, partProfile.ts profileCamera, with the profile it serves), so the view's camera feeds (viewport/cameraFeeds.ts) read it without
// knowing rigs. The rig hands the groups up as Content.cameras; refresh resolves the params again.

import type { Group } from 'three'
import { resolveCamera, type CameraSpec } from '../../../core/parts/partCamera'
import type { PartPackage } from '../../../core/parts/partPackage'
import { profileCamera, resolveProfile, type ProfileSpec } from '../../../core/parts/partProfile'

export const CAMERA_MARK = 'oipCamera'

/** What a camera link's group carries. */
export interface CameraMark {
  link: string
  spec: CameraSpec
  /** a profiler's link: the profile the picture is turned into */
  profile?: ProfileSpec
}

/** A camera or profiler link, with how its mark is resolved at the part's params. */
type CameraLink = { group: Group; resolve: (params: Readonly<Record<string, unknown>>) => CameraMark }

export function createRigCameras(geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, linkGroups: ReadonlyMap<string, Group>): CameraLink[] {
  const out: CameraLink[] = []
  for (const { name, camera, profile } of geo.links) {
    const group = camera || profile ? linkGroups.get(name) : undefined
    if (!group) continue
    if (camera) out.push({ group, resolve: (params) => ({ link: name, spec: resolveCamera(camera, params) }) })
    else
      out.push({
        group,
        resolve: (params) => {
          const p = resolveProfile(profile!, params)
          return { link: name, spec: profileCamera(p), profile: p }
        },
      })
  }
  refreshRigCameras(out, {})
  return out
}

/** Resolve each camera at the part's params (default-resolved). */
export function refreshRigCameras(cameras: readonly CameraLink[], params: Readonly<Record<string, unknown>>): void {
  for (const c of cameras) c.group.userData[CAMERA_MARK] = c.resolve(params)
}
