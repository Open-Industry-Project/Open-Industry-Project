import type { PartInstance } from './types'
import type { SnapEdgeMount } from './parts/partApi'
import { rustStructureConnections } from './geometry/partGeometryLayout'
import { getPackage } from './parts/partRegistry'
import { memoizeByParticipants } from './memoParts'
import { edgeMountContact } from './snap/snapConnectors'

/**
 * Geometry-derived structure connections between a part that meets a deck edge and the deck's host (the
 * platform's connection/stair-connection detection, opened to any part: docs/part-snap-cuts.md). When a guest's
 * edge-mount contact is on a platform's deck edge (snapFeatures, `edgeMount`), each effect the guest declares
 * happens:
 *
 *  1. `opens` - a gap in the host's links that run on that edge (`onEdge`) over the guest's width, so a flight
 *     is walkable onto the deck. Ranges per edge, centred on the edge's run axis.
 *  2. `notch` - a rectangular cut in the deck where the guest's footprint (origin → contact) overlaps the deck
 *     interior (the deck hole). Edge-flush seats (the contact on the edge, the part outside) only nick the
 *     rim, so there is no notch. A notch is cut when a flight is placed over the deck.
 *  3. `lift` - the guest itself, once its contact is on the edge, lifts its whole rig so the contact sits
 *     flush with the deck top and the handrail runs continuous into the platform railing. Lifting only the
 *     landing would leave a jog in the rail at the top post. `anchor: 'floor'` links stretch back down so the foot
 *     stays on the floor. The lift (deckTop − contact height) is the map value.
 *
 * All transient (never serialised); recomputed every render/sim sync, mirroring the conveyor guard-merge
 * (guardOpenings.ts). A platform is any part advertising a `deck` snap surface with a heightParam (its
 * length/width/height params give the deck). A guest is any part whose `edgeMount` declares one of the effects
 * (its contact point and `alongParam` width give where and how wide). See docs/part-snap-cuts.md.
 */

export type Range = [number, number]

export interface PlatformOpenings {
  /** +X edge (x = +length/2), ranges in z */
  posX: Range[]
  /** -X edge (x = -length/2), ranges in z */
  negX: Range[]
  /** +Z edge (z = +width/2), ranges in x */
  posZ: Range[]
  /** -Z edge (z = -width/2), ranges in x */
  negZ: Range[]
}

/** a rectangular hole to cut from the deck, in platform-local XZ (clamped to the deck) */
export interface DeckNotch {
  x0: number
  x1: number
  z0: number
  z1: number
}

export interface PlatformConnection {
  openings: PlatformOpenings
  notches: DeckNotch[]
}

export interface StructureConnections {
  /** platforms that gained a railing gap and/or a deck notch, keyed by part id */
  platform: Map<string, PlatformConnection>
  /** guests that declare `lift` and meet a platform deck edge, by part id → the local-Y lift that raises the
   *  contact flush to the deck top (deckTop − contact height; ≤ half a unit for a whole-unit `fromFloor` fit).
   *  Named for its first user, the staircase; every lifted edge-mount guest is listed here. */
  stairTopConnected: Map<string, number>
}

function numParam(part: PartInstance, name: string): number | null {
  const v = (part.params as Record<string, unknown>)[name]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

// --- part identification (SDK parts, via their declarative snap) -----------------------------------------

export interface PlatformDeck {
  hl: number
  hw: number
  deckTop: number
}

/** a platform: a part advertising a `deck` snap surface carrying a heightParam. Its length/width/height params
 *  give the deck rectangle + elevation; the origin sits at the deck top (examples/parts/platform/behavior.oips). Exported
 *  for the leg-rest resolver (legRests.ts), which reuses the same deck discovery for leg footing. */
export function platformDeck(part: PartInstance): PlatformDeck | null {
  if (part.type !== 'part') return null
  const surface = getPackage(part.packageId)?.snap?.surfaces?.find((s) => s.kind === 'deck' && s.heightParam)
  if (!surface) return null
  const len = numParam(part, surface.lengthParam)
  const wid = numParam(part, surface.widthParam)
  if (len === null || wid === null || len <= 0 || wid <= 0) return null
  return { hl: len / 2, hw: wid / 2, deckTop: part.position[1] }
}

/** a guest: a part whose `edgeMount` declares an effect on the deck it meets (opens / notch / lift) */
interface EdgeGuest {
  em: SnapEdgeMount
  /** extent along the edge (the mount's alongParam): the width of the gap it opens */
  width: number
  /** the contact point in the part's local frame, at its current params */
  at: [number, number, number]
  /** world Y of the contact (the height that has to meet the deck plane) */
  topY: number
}

function edgeGuest(part: PartInstance): EdgeGuest | null {
  if (part.type !== 'part') return null
  const em = getPackage(part.packageId)?.snap?.edgeMount
  if (!em || !(em.opens || em.notch || em.lift)) return null
  const width = numParam(part, em.alongParam)
  if (width === null || width <= 0) return null
  const at = em.facing === 'into' ? edgeMountContact(em, part.params as Record<string, unknown>) : ([0, 0, 0] as [number, number, number])
  return { em, width, at, topY: part.position[1] + at[1] }
}

/**
 * Compute every deck-edge connection in a scene: each platform's railing openings + deck notches, and the guests
 * lifted flush onto a deck. Keyed by part id; only affected parts appear. Guests = parts with an effect-declaring
 * edgeMount; hosts = platforms.
 */
function computeStructureConnectionsUncached(parts: readonly PartInstance[]): StructureConnections {
  const platform = new Map<string, PlatformConnection>()
  const stairTopConnected = new Map<string, number>()
  const platforms: { part: PartInstance; deck: PlatformDeck }[] = []
  const guests: { part: PartInstance; g: EdgeGuest }[] = []
  for (const p of parts) {
    const deck = platformDeck(p)
    if (deck) { platforms.push({ part: p, deck }); continue }
    const g = edgeGuest(p)
    if (g) guests.push({ part: p, g })
  }
  if (platforms.length === 0 || guests.length === 0) return { platform, stairTopConnected }

  const res = rustStructureConnections(
    platforms.map(({ part, deck }) => ({
      px: part.position[0], py: deck.deckTop, pz: part.position[2], yaw: part.rotationY, hl: deck.hl, hw: deck.hw,
    })),
    guests.map(({ part, g }) => ({
      px: part.position[0], py: part.position[1], pz: part.position[2], yaw: part.rotationY,
      width: g.width, at: g.at,
      facingInto: g.em.facing === 'into', opens: !!g.em.opens, notch: !!g.em.notch, lift: !!g.em.lift,
    })),
  )
  for (const r of res.platforms) {
    platform.set(platforms[r.hostIndex]!.part.id, {
      openings: { posX: r.posX, negX: r.negX, posZ: r.posZ, negZ: r.negZ },
      notches: r.notches,
    })
  }
  for (const [gi, lift] of res.lifts) {
    stairTopConnected.set(guests[gi]!.part.id, lift)
  }
  return { platform, stairTopConnected }
}

/** Memoized on the participating parts (platforms + guests) like every other scene resolver
 *  (docs/seam-resolvers.md): a sync that moves neither recomputes nothing. */
export const computeStructureConnections = memoizeByParticipants(
  (p) => platformDeck(p) !== null || edgeGuest(p) !== null,
  computeStructureConnectionsUncached,
)

/** stable key for change detection between renders (positions drift continuously during a drag) */
export function platformConnectionKey(c: PlatformConnection | undefined): string {
  if (!c) return ''
  return JSON.stringify([c.openings.posX, c.openings.negX, c.openings.posZ, c.openings.negZ, c.notches])
}
