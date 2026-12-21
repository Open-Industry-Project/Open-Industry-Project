import type { RigParams } from '../../core/rig/rigPose'
import { resolvePartParams } from '../../core/geometry/geometryEval'
import { bedView } from '../../core/parts/partGeometry'
import { beltXToS, beltXToSExt, buildBeltPath } from '../../core/conveyor/beltPath'
import { withGuardGaps, type GuardOpenings } from '../../core/guards/guardOpenings'
import { guardHoleRows } from '../../core/guards/guardHoles'
import type { GuardHoles } from '../../core/guards/guardHoles'
import type { GuardExtents } from '../../core/guards/guardExtents'
import { guardMitreRows, withSnapExtents } from '../../core/guards/guardExtents'
import type { LegRestRows } from '../../core/legRests'
import { withLegRests } from '../../core/legRests'
import type { ParamValue } from '../../core/parts/partApi'
import type { PartPackage } from '../../core/parts/partPackage'
import type { SdkPart } from '../../core/types'

// Fold the host-computed neighbour guard openings (centreline X) into a belt-like part's `guardOpenings`
// param as arc-length rows ([s0, s1, side]: −1 left / +1 right), so the pure geometry() cuts the guard ribbon
// where a conveyor butts - the same openings the sim cuts for collision. A no-op unless the part is belt-like
// and declares a `guardOpenings` param (the cut convention). geometry() stays world-unaware: the host resolves
// the neighbour fact and injects it as ordinary params, exactly like rest:'surfaceBelow' fills standHeight.
function withNeighborOpenings(p: SdkPart, pkg: PartPackage, params: Record<string, ParamValue>, openings?: GuardOpenings): Record<string, ParamValue> {
  if (!openings || (openings.left.length === 0 && openings.right.length === 0) || !pkg.params.guardOpenings) return params
  const view = bedView(p, 'path')
  if (!view) return params
  const path = buildBeltPath(view.segments, view.height)
  const rows: number[][] = []
  for (const [a, b] of openings.left) rows.push([beltXToS(path, a), beltXToS(path, b), -1])
  for (const [a, b] of openings.right) rows.push([beltXToS(path, a), beltXToS(path, b), 1])
  const existing = Array.isArray(params.guardOpenings) ? (params.guardOpenings as number[][]) : []
  return { ...params, guardOpenings: [...existing, ...rows] }
}

// Fold the host-derived sensor-beam holes (guardHoles.ts) into a function conveyor's `guardHoles` param as rows
// [x, y, side ±1], so its geometry() splits the guard sheet around each and draws the holed panel. x arrives in the
// host's guard frame: a belt-like part's plan X becomes arc length here (the frame its guard is built in, as for
// openings), extended along the end tangents, since its guards run on around each end drum and a hole there is
// negative or past the path's length; a centre-origin bed's X and a curve's arc angle pass through. A no-op unless
// the part declares the param (the hole convention) - a conveyor that doesn't draw holes keeps solid guards.
function withGuardHoles(p: SdkPart, pkg: PartPackage, params: Record<string, ParamValue>, holes?: GuardHoles): Record<string, ParamValue> {
  if (!holes || !pkg.params.guardHoles) return params
  const view = bedView(p, 'path')
  const path = view ? buildBeltPath(view.segments, view.height) : null
  const rows = guardHoleRows(holes).map(([x, y, side]) => [path ? beltXToSExt(path, x!) : x!, y!, side!])
  return rows.length ? { ...params, guardHoles: rows } : params
}

// Fold the junction mitres (guardExtents.ts GuardMitre) at this part's opening ends and its own extents ends into its
// `guardMitres` param as rows [x, c, side ±1], so geometry() cuts each guard end that meets another guard on the one
// plane both share. x stays in plan local X on every family: a belt matches it against its pieces' plan ends rather
// than arc length. A no-op unless the part declares the param (the cut convention).
// The same fold carries a mover's rail cuts (GuardExtents.railCuts) into `railCuts`, same row shape: where its frame
// rails stop against the host's frame, which stays whole.
function withGuardMitres(pkg: PartPackage, params: Record<string, ParamValue>, openings?: GuardOpenings, extents?: GuardExtents): Record<string, ParamValue> {
  let out = params
  const rows = pkg.params.guardMitres ? guardMitreRows(openings?.mitres, extents?.mitres) : []
  if (rows.length) out = { ...out, guardMitres: rows }
  const rails = pkg.params.railCuts ? guardMitreRows(extents?.railCuts) : []
  if (rails.length) out = { ...out, railCuts: rails }
  return out
}

export function drawnParams(p: SdkPart, pkg: PartPackage, openings?: GuardOpenings, extents?: GuardExtents, legRests?: LegRestRows, holes?: GuardHoles) {
  const overrides = p.params as RigParams
  return withGuardMitres(pkg, withGuardHoles(p, pkg, withLegRests(p, withSnapExtents(p, withGuardGaps(p, withNeighborOpenings(p, pkg, resolvePartParams(pkg.params, overrides), openings), openings), extents), legRests), holes), openings, extents)
}
