import type { BedGuardSource } from '../core/conveyor/conveyorBeds'
import { beltGuardWalls, type GuardWall } from '../core/guards/beltGuards'
import { curvedGuardWalls } from '../core/guards/curvedGuards'
import { sweptGuardWalls } from '../core/guards/sweptGuards'
import { functionStaticHulls, functionStaticWalls } from '../core/guards/functionGuards'
import type { GuardExtents } from '../core/guards/guardExtents'
import type { GuardOpenings } from '../core/guards/guardOpenings'
import type { GuardRun } from '../core/guards/guardRuns'
import type { PartPackage } from '../core/parts/partPackage'
import { qApply } from '../core/rig/rigPose'
import { rotateXZ } from '../core/transforms'
import type { SdkPart } from '../core/types'
import { BUILDING_FRICTION } from './bodyFactory'
import type { PartBodies } from './partBodies'

type Solids = {
  [K in 'addStaticBox' | 'addStaticBoxQuat' | 'addStaticHull']: (...args: Parameters<PartBodies[K]>) => void
}

// The owner of a merged wall emits one box spanning both parts.
// Separate bodies would catch cargo at their seam.
function guards(bodies: Solids, walls: readonly GuardWall[], run?: GuardRun): void {
  for (const w of walls) {
    const spans = run?.walls[w.key] ?? [[-w.halfLen, w.halfLen] as const]
    for (const [lo, hi] of spans) {
      if (hi - lo <= 1e-4) continue
      const d = qApply(w.quat, [(lo + hi) / 2, 0, 0])
      const [x, y, z, q] = w.quat
      bodies.addStaticBoxQuat((hi - lo) / 2, w.hy, w.hz, w.pos[0] + d[0], w.pos[1] + d[1], w.pos[2] + d[2], { x, y, z, w: q }, 0)
    }
  }
}

/** Use the guard resolver's wall keys and bed family, including openings
 * and snap extents on merged runs. An authored hull never merges. */
export function addDrawnColliders(bodies: Solids, part: SdkPart, pkg: PartPackage, source: BedGuardSource = 'authored',
  openings?: GuardOpenings, extents?: GuardExtents, run?: GuardRun): void {
  switch (source) {
    case 'belt': return guards(bodies, beltGuardWalls(part, pkg, openings, extents), run)
    case 'curve': return guards(bodies, curvedGuardWalls(part), run)
    case 'sweep': return guards(bodies, sweptGuardWalls(part), run)
    case 'rigLinks': case 'none': return
    case 'authored':
      extents = undefined
      run = undefined
      break
    case 'authoredMerging': break
  }
  const [px, py, pz] = part.position
  for (const h of functionStaticHulls(part, pkg)) {
    bodies.addStaticHull(h.points, px, py, pz, part.rotationY, h.friction ?? BUILDING_FRICTION)
  }
  for (const w of functionStaticWalls(part, pkg, extents, openings)) {
    const spans = run?.walls[w.key] ?? [[-w.hx, w.hx] as const]
    for (const [lo, hi] of spans) {
      if (hi - lo <= 1e-4) continue
      const r = rotateXZ(w.localCx + (lo + hi) / 2, w.localCz, part.rotationY)
      bodies.addStaticBox((hi - lo) / 2, w.hy, w.hz, px + r.x, py + w.localCy, pz + r.z, part.rotationY, w.friction ?? 0)
    }
  }
}
