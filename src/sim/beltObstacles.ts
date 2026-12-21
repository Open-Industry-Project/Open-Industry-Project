import { wallSpansOf } from '../core/guards/guardRuns'
import type { PartPackage } from '../core/parts/partPackage'
import { withProbePackage } from '../core/parts/partRegistry'
import { resolvePartParams } from '../core/parts/partScript'
import type { Quat, RigParams, Vec3 } from '../core/rig/rigPose'
import { resolveScene, type ResolvedContext } from '../core/scene/sceneResolve'
import { structureCutGeo } from '../core/structureCuts'
import { layoutData, layoutKernel } from './layoutKernel'
import type { SdkPart } from '../core/types'
import type { ProjectSpec } from './beltProject'
import { addDrawnColliders } from './partColliders'
import { buildRigBodies } from './rigBuild'

type Obstacles = ProjectSpec['solids']
export type Fixture = { part: SdkPart; pkg: PartPackage; hash: string; bed: boolean }

/** Reuse the full contact builder to bound each obstacle. Cylinders
 * and hulls use enclosing boxes. Reaching a bound requires full contact. */
export function obstacles(out: Obstacles, part: SdkPart, pkg: PartPackage, params: RigParams, ctx?: ResolvedContext) {
  const id = part.id
  function box(hx: number, hy: number, hz: number, x: number, y: number, z: number, yaw: number, friction: number) {
    out.push({ id, hx, hy, hz, x, y, z, yaw, friction })
  }
  function oriented(hx: number, hy: number, hz: number, pos: Vec3, q: Quat, friction: number) {
    const d = layoutData(7)
    d.set([hx, hy, hz])
    d.set(q, 3)
    const tilted = layoutKernel().oriented()
    out.push({ id, hx: d[0]!, hy: d[1]!, hz: d[2]!, x: pos[0], y: pos[1], z: pos[2], yaw: d[3]!, friction,
      ...(tilted ? { shape: { q, half: [hx, hy, hz] as Vec3 } } : {}) })
  }

  if (pkg.geometry.kind === 'rig') {
    const geo = structureCutGeo(pkg.geometry, id, params, ctx?.structConn)
    const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
    buildRigBodies<void, void>({
      bodyId() {},
      staticBox: box, kinematicBoxQuat: oriented, staticBoxQuat: oriented,
      kinematicCylinderQuat: (r, h, pos, q, grip) => oriented(r, h, r, pos, q, grip),
      registerConveyor() { throw Error('Expected a stationary fixture on ' + id) },
    }, geo, part.position, part.rotationY, scale, params, pkg.params)
    return
  }
  addDrawnColliders({
    addStaticBox: box,
    addStaticBoxQuat: (hx, hy, hz, x, y, z, q, grip) => oriented(hx, hy, hz, [x, y, z], [q.x, q.y, q.z, q.w], grip),
    addStaticHull(points, x, y, z, yaw, friction) {
      const pointsData = layoutData(3 * points.length)
      let at = 0
      for (const p of points) {
        pointsData[at++] = p.x
        pointsData[at++] = p.y
        pointsData[at++] = p.z
      }
      layoutKernel().hull(x, y, z, yaw)
      const d = layoutData(6)
      box(d[0]!, d[1]!, d[2]!, d[3]!, d[4]!, d[5]!, yaw, friction)
    },
  }, part, pkg)
}

// Resolve every verified family together. A pair of beds can share
// a guard, and stairs can cut a platform's deck and railing.
export function resolveFixtures(out: Obstacles, fixtures: Fixture[]) {
  const families = [...new Map(fixtures.map(f => [f.hash, f.pkg]))]
  const probes = new Map<string, PartPackage>()
  function resolve(at: number): void {
    const family = families[at]
    if (family) return withProbePackage(family[1], probe => {
      probes.set(family[0], probe)
      resolve(at + 1)
    })
    const parts = fixtures.map(({ hash, part }) => ({ ...part, packageId: probes.get(hash)!.id }))
    const resolved = resolveScene(parts, 'sim')
    for (const [i, part] of parts.entries()) {
      const ctx = resolved.get(part.id)
      const { hash, bed } = fixtures[i]!
      if (!bed) {
        const pkg = probes.get(hash)!
        obstacles(out, part, pkg, resolvePartParams(pkg.params, part.params) as RigParams, ctx)
        continue
      }
      for (const wall of wallSpansOf(part, ctx?.openings, ctx?.extents)) {
        const spans = ctx?.guardRun?.walls[wall.key] ?? wall.spans
        for (const [lo, hi] of spans) {
          const d = layoutData(6)
          d.set(wall.origin)
          d.set(wall.axis, 3)
          if (layoutKernel().guard(lo, hi)) out.push({ id: part.id, x: d[0]!, y: d[1]!, z: d[2]!,
            hx: d[3]!, hy: wall.hy, hz: wall.hz, pitch: d[4]!, yaw: part.rotationY, friction: 0 })
        }
      }
    }
  }
  resolve(0)
}
