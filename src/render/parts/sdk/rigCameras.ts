// Camera links of a rig (RigLink.camera, buildRig in rig.ts). Each link's group carries what its camera takes at the
// part's params, as `userData[CAMERA_MARK]`, so the view's camera feeds (viewport/cameraFeeds.ts) read it without
// knowing rigs. The rig hands the groups up as Content.cameras; refresh resolves the params again.

import type { Group } from 'three'
import { resolveCamera, type CameraSpec } from '../../../core/parts/partCamera'
import type { PartPackage, RigCamera } from '../../../core/parts/partPackage'

export const CAMERA_MARK = 'oipCamera'

/** What a camera link's group carries. */
export interface CameraMark {
  link: string
  spec: CameraSpec
}

type CameraLink = { group: Group; link: string; camera: RigCamera }

export function createRigCameras(geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, linkGroups: ReadonlyMap<string, Group>): CameraLink[] {
  const out: CameraLink[] = []
  for (const link of geo.links) {
    const group = link.camera ? linkGroups.get(link.name) : undefined
    if (group && link.camera) out.push({ group, link: link.name, camera: link.camera })
  }
  refreshRigCameras(out, {})
  return out
}

/** Resolve each camera at the part's params (default-resolved). */
export function refreshRigCameras(cameras: readonly CameraLink[], params: Readonly<Record<string, unknown>>): void {
  for (const c of cameras) c.group.userData[CAMERA_MARK] = { link: c.link, spec: resolveCamera(c.camera, params) } satisfies CameraMark
}
