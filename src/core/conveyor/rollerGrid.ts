import type { PartInstance } from '../types'
import { ARC_END_EXT, ROLLER_PITCH, ROLLER_RADIUS } from '../types'
import { forwardXZ } from '../math'
import { rustResolveRollerGrids, rustRollerStations } from '../geometry/partGeometryLayout'
import { bedView, conveyorEndsOf, isWorldPhaseRollerBed, rectangleBedOf, resolveInclineRad } from '../parts/partGeometry'
import { getPackage, registryRevision } from '../parts/partRegistry'
import { memoizeByParticipants } from '../memoParts'

/**
 * World-space roller pitch grid (instanced-mesh rollers + conveyor snapping).
 *
 * Rollers sit at world points whose projection onto the conveyor axis is a multiple of the
 * roller pitch, so two collinear conveyors drop rollers on the same grid lines
 * automatically - a butt join always reads as one continuous bed, with no
 * snap-time communication. The grid passes through `anchor` (a curved
 * conveyor's end roller, or an anchor inherited down a chain of collinear
 * straights) when one exists, else through the world origin.
 *
 * A curve's end roller is on its end face unless its part says how far in it stands (ConveyorDecl
 * `endRollerInset`). The anchor is that axle either way, so the straight bed's first roller is one pitch on from it.
 */

/** Resolved grid inputs for one straight roller bed (the instanced-roller grid arguments). */
export interface RollerGrid {
  /** world point the grid line passes through; null = world origin */
  anchor: readonly [number, number, number] | null
  /** nudge the low (back / -X) edge roller inward by the roller radius; suppressed at a collinear butt */
  nudgeLo: boolean
  /** nudge the high (front / +X) edge roller inward; suppressed at a collinear butt */
  nudgeHi: boolean
}

const DEFAULT_GRID: RollerGrid = { anchor: null, nudgeLo: true, nudgeHi: true }

/** Stable string for a resolved roller grid, to detect neighbour-driven changes (positions drift
 *  continuously during a drag). The render-side twin of openingsKey/extentsKey. */
export function gridSignature(grid: RollerGrid | undefined): string {
  if (!grid) return ''
  const a = grid.anchor
  return `${a ? `${a[0].toFixed(4)},${a[2].toFixed(4)}` : '-'}|${grid.nudgeLo ? 1 : 0}${grid.nudgeHi ? 1 : 0}`
}

interface RollerBed {
  lo: number
  hi: number
  radius: number
  pitch: number
}

/** pitch + tube radius of an SDK roller bed: the pitch is the maxSpacing of its worldPhase distribute link (the
 *  roller spacing), falling back to the v1 light-class pitch; the radius is the shared duty-class tube (only the
 *  retired `kind:'roller'` link could declare its own). */
function sdkRollerSpec(part: PartInstance): { pitch: number; radius: number } {
  const pkg = part.type === 'part' ? getPackage(part.packageId) : undefined
  if (pkg && pkg.geometry.kind === 'rig') {
    for (const l of pkg.geometry.links) {
      const s = l.array?.distribute
      if (s?.worldPhase && typeof s.maxSpacing === 'number' && s.maxSpacing > 0) {
        return { pitch: s.maxSpacing, radius: ROLLER_RADIUS }
      }
    }
  }
  return { pitch: ROLLER_PITCH, radius: ROLLER_RADIUS }
}

/** the roller pitch of a straight SDK roller bed (for the track-snap engine), or null when the part isn't one */
export function rollerBedPitch(part: PartInstance): number | null {
  return isWorldPhaseRollerBed(part) && rectangleBedOf(part) ? sdkRollerSpec(part).pitch : null
}

/** local +X span + roller radius/pitch of a straight SDK roller bed (centre-origin), or null otherwise. An
 *  SDK roller conveyor is a custom rig whose rollers sit on the shared world pitch grid (isWorldPhaseRollerBed),
 *  so it anchors + continues across snapped beds. */
function rollerBed(part: PartInstance): RollerBed | null {
  if (!isWorldPhaseRollerBed(part)) return null
  const view = rectangleBedOf(part)
  if (!view) return null
  // centre-origin: bed spans local x ±length/2
  const spec = sdkRollerSpec(part)
  return { lo: -view.length / 2, hi: view.length / 2, radius: spec.radius, pitch: spec.pitch }
}

/**
 * Local +X offsets (from the part origin) of each roller - the
 * instanced-roller local-X layout.
 *
 * Rollers fall on the world pitch grid through `grid.anchor` (else world
 * origin). Edge rollers are pulled inward by the roller radius so the tube
 * doesn't poke past the footprint, unless that end abuts a collinear neighbour
 * (`grid.nudgeLo/Hi` false), where the seam roller must stay on the shared grid.
 * When anchored, rollers within half a pitch of the anchor are dropped (the
 * anchoring curve owns that seam roller). Returns [] for non-roller parts.
 */
export function rollerStations(part: PartInstance, grid: RollerGrid = DEFAULT_GRID): number[] {
  const bed = rollerBed(part)
  if (!bed) return []
  return rustRollerStations(
    part.position[0], part.position[2], part.rotationY,
    bed.lo, bed.hi, bed.radius, bed.pitch,
    grid.anchor, grid.nudgeLo, grid.nudgeHi,
  )
}

// --- neighbour-aware grid resolution -----------------------------------------

interface GridNode {
  id: string
  isStraight: boolean // roller_conveyor: resolved (anchor + butt flags)
  isCurve: boolean // curved roller bed: anchor source only, never resolved
  axis: { x: number; z: number }
  /** sin of the bed's incline along +axis (0 flat): two beds only continue one grid when their slopes match too */
  rise: number
  center: { x: number; z: number }
  ends: { end: 'front' | 'back'; x: number; y: number; z: number }[]
  /** a curve whose end axles stand inside it: how far its end axle is from its snap end, along the bed it butts
   *  (the declared inset plus the end's lead-in). 0 for an axle on the end face, and for a straight */
  axleBack: number
}

/**
 * A curved roller bed a butted straight anchors its grid to: the built-in `curved_roller_conveyor`, or an SDK
 * curved bed that butts flush (its snap `endExt` is below the belt half-pulley). Its end roller seeds the shared
 * pitch. A curved belt (endExt == ARC_END_EXT) has no rollers to continue, so it is excluded, like the built-in
 * `curved_belt_conveyor` (not a grid node). So is any curve that declares a belt surface, whatever its gap: a
 * shallow curved belt's drum-radius endExt (height / 2) is below ARC_END_EXT too.
 */
function isCurveAnchor(part: PartInstance): boolean {
  const v = bedView(part, 'arc')
  if (v === null || v.endExt >= ARC_END_EXT - 1e-6) return false
  return !(part.type === 'part' && getPackage(part.packageId)?.conveyor?.surface === 'belt')
}

function makeNode(part: PartInstance): GridNode | null {
  // a built-in straight roller bed or an SDK custom straight roller bed (world-phase array grid). Both place
  // rollers on the shared world pitch grid, so both take part in anchor propagation (docs/seam-resolvers.md).
  const isStraight = isWorldPhaseRollerBed(part)
  const isCurve = isCurveAnchor(part)
  if (!isStraight && !isCurve) return null
  const f = forwardXZ(part.rotationY)
  const inset = isCurve && part.type === 'part' ? (getPackage(part.packageId)?.conveyor?.endRollerInset ?? 0) : 0
  return {
    id: part.id,
    isStraight,
    isCurve,
    axleBack: inset > 0 ? inset + (bedView(part, 'arc')?.endExt ?? 0) : 0,
    axis: f,
    rise: Math.sin(resolveInclineRad(part)),
    center: { x: part.position[0], z: part.position[2] },
    ends: conveyorEndsOf(part).map((e) => ({ end: e.end, x: e.x, y: e.y, z: e.z })),
  }
}

// A drag changes only the endpoints of the beds it moves.
const nodesByPart = new WeakMap<PartInstance, { revision: number; node: GridNode | null }>()
function gridNode(part: PartInstance): GridNode | null {
  const revision = registryRevision()
  const old = nodesByPart.get(part)
  if (old?.revision === revision) return old.node
  const node = makeNode(part)
  nodesByPart.set(part, { revision, node })
  return node
}

/**
 * Resolve the world-pitch grid of every straight roller conveyor from its
 * butted neighbours - the roller-grid resolver plus the
 * roller-refresh anchor-propagation cascade.
 *
 * A straight that butts a curved roller conveyor anchors its grid to that
 * curve's contacting end; the anchor then propagates down chains of collinear
 * straights so the whole run shares one phase. Each end abutting a collinear
 * roller neighbour suppresses that end's edge nudge so the seam roller stays on
 * the grid. Only straight `roller_conveyor` parts get an entry (curves render
 * angularly; spurs always use the default grid); callers fall back to the
 * default grid for ids absent from the map.
 *
 * Memoized on grid-node part identity (memoParts.ts): the per-frame transient sync of
 * dragging a non-participant part reuses the cached map instead of re-resolving.
 */
export const resolveRollerGrids = memoizeByParticipants(
  (p) => gridNode(p) !== null,
  resolveRollerGridsUncached,
)

function resolveRollerGridsUncached(parts: readonly PartInstance[]): Map<string, RollerGrid> {
  const nodes: GridNode[] = []
  for (const part of parts) {
    const n = gridNode(part)
    if (n) nodes.push(n)
  }
  const grids = new Map<string, RollerGrid>()
  for (const r of rustResolveRollerGrids(nodes)) {
    const node = nodes[r.index]!
    grids.set(node.id, { anchor: r.anchor, nudgeLo: r.nudgeLo, nudgeHi: r.nudgeHi })
  }
  return grids
}
