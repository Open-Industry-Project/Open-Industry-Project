import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import type { BehaviorRecord } from './worldTypes'
import type { ConveyorFacets } from './conveyorFacets'

const enum Track { Flat, Hinged, Curve, SweepArc, SweepLine, Plain }

/** The seven static columns of a resolve_drive row, as in deckDrive.writeRows.
 * Null stands for an absent number. The live body supplies a hinged deck's rotation. */
export function nativeWorldDrives(part: BehaviorRecord, entries: readonly ConveyorEntry[]) {
  if (!entries.length) return
  return entries.map((entry, i) => {
    const curve = part.deckCurves?.[i]
    const tan = entry.kind === 'linear' ? entry.tan : undefined
    const row = (kind: Track, a?: number, b?: number, c?: number, rise?: number) =>
      [kind, a ?? null, b ?? null, c ?? null, rise ?? null, tan?.x ?? null, tan?.y ?? null]
    if (!part.conveyorEntries) return row(Track.Plain)
    if (curve) return row(Track.Curve, curve.cx, curve.cz, curve.omegaPerSpeed, curve.rise)
    if (entry.kind === 'arc' && entry.omegaPerSpeed !== undefined) {
      return row(Track.SweepArc, entry.cx, entry.cz, entry.omegaPerSpeed, entry.rise)
    }
    if (entry.kind === 'linear' && entry.dir) return row(Track.SweepLine, entry.dir.x, entry.dir.y, entry.dir.z)
    return row(part.deckBodies?.[i] ? Track.Hinged : Track.Flat)
  })
}

/** The rig already publishes independent body poses. A carrier never inherits the main belt's velocity. */
export function checkCopyDecks(part: BehaviorRecord, facets: Pick<ConveyorFacets, 'slotsFor'>, mounted: ReadonlyMap<number, number>) {
  for (const deck of part.copyDecks ?? []) {
    if (deck.entries.length !== deck.bodies.length || part.copySpeeds?.[deck.link]?.some(speed => speed !== 0)) {
      throw Error('An independently commanded carrier needs the script host')
    }
    for (const [i, entry] of deck.entries.entries()) {
      const slots = facets.slotsFor(entry)
      if (entry.vx || entry.vy || entry.vz || slots.length !== 1 || mounted.get(deck.bodies[i]!.id) !== slots[0]) {
        throw Error('Invalid native carrier binding for ' + part.partId)
      }
    }
  }
}
