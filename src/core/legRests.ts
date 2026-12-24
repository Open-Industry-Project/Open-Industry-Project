// Geometry-derived per-leg footing for a legged conveyor crossing a platform;
// segment clipping and deck-elevation sweep run in Rust (engine/part-geometry/src/structure_cuts.rs).

import { standToFloor } from './stand'
import { FLOOR_SURFACE_Y } from './types'
import type { PartInstance } from './types'
import type { ParamValue } from './parts/partApi'
import { partFootprint, surfaceBelowParam } from './parts/partGeometry'
import { getPackage } from './parts/partRegistry'
import { platformDeck } from './structureConnections'
import { memoizeByParticipants } from './memoParts'
import { rustLegRests } from './geometry/partGeometryLayout'

/** rows [x0, x1, dy]: local-X interval + foot offset above the part's own floor plane (may be negative) */
export type LegRestRows = number[][]

function legStandHeight(part: PartInstance): number | null {
  if (part.type !== 'part') return null
  const pkg = getPackage(part.packageId)
  if (!pkg) return null
  let standName: string | null = null
  if (pkg.params['legRests']) standName = surfaceBelowParam(part)
  else if (pkg.geometry.kind === 'rig') {
    for (const l of pkg.geometry.links) {
      if (l.shape.kind === 'leg' && !l.shape.arc) { standName = l.shape.standParam; break }
    }
  }
  if (!standName) return null
  const v = (part.params as Record<string, unknown>)[standName]
  if (typeof v === 'number' && v > 0) return v
  const floor = standToFloor(part.position[1])
  if (floor !== undefined) return floor
  const d = pkg.params[standName]?.default
  return typeof d === 'number' && d > 0 ? d : null
}

function computeSceneLegRestsUncached(parts: readonly PartInstance[]): Map<string, LegRestRows> {
  const out = new Map<string, LegRestRows>()
  const decks: { px: number; pz: number; yaw: number; hl: number; hw: number; top: number }[] = []
  const leggedParts: PartInstance[] = []
  const legged: { px: number; py: number; pz: number; yaw: number; stand: number; cx: number; cz: number; hx: number }[] = []
  for (const p of parts) {
    const deck = platformDeck(p)
    if (deck) {
      decks.push({ px: p.position[0], pz: p.position[2], yaw: p.rotationY, hl: deck.hl, hw: deck.hw, top: deck.deckTop })
      continue
    }
    const stand = legStandHeight(p)
    if (stand !== null) {
      const fp = partFootprint(p)
      leggedParts.push(p)
      legged.push({
        px: p.position[0],
        py: p.position[1],
        pz: p.position[2],
        yaw: p.rotationY,
        stand,
        cx: fp.cx ?? 0,
        cz: fp.cz ?? 0,
        hx: fp.hx,
      })
    }
  }
  if (decks.length === 0 || legged.length === 0) return out
  for (const [idx, rows] of rustLegRests(decks, legged, FLOOR_SURFACE_Y)) {
    out.set(leggedParts[idx]!.id, rows)
  }
  return out
}

export const computeSceneLegRests = memoizeByParticipants(
  (p) => legStandHeight(p) !== null || platformDeck(p) !== null,
  computeSceneLegRestsUncached,
)

export function withLegRests(
  part: PartInstance,
  params: Record<string, ParamValue>,
  rests: LegRestRows | undefined,
): Record<string, ParamValue> {
  if (!rests || rests.length === 0 || part.type !== 'part') return params
  if (!getPackage(part.packageId)?.params['legRests']) return params
  return { ...params, legRests: rests as unknown as ParamValue }
}

export function legRestDyAt(rests: LegRestRows | undefined, x: number): number {
  if (rests) for (const r of rests) if (x >= r[0]! && x <= r[1]!) return r[2]!
  return 0
}

export function legRestsKey(rests: LegRestRows | undefined): string {
  if (!rests || rests.length === 0) return ''
  return JSON.stringify(rests)
}
