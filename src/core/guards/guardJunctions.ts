import { GUARD_CONTACT_HEIGHT, GUARD_CONTACT_TOLERANCE, type PartInstance } from '../types'
import { beltProfile, type BedGuardHost } from '../conveyor/conveyorBeds'
import { bedOf, bedView, conveyorEndsOf, guardPusherContacts, isConveyorLike, isGuardPusher, resolveInclineRad } from '../parts/partGeometry'
import { registryRevision } from '../parts/partRegistry'
import { rustGuardJunctions, type GuardCut, type GuardOpener } from '../geometry/partGeometryKernel'

export function isOpener(p: PartInstance): boolean {
  return p.type === 'part' && (isConveyorLike(p) || isGuardPusher(p))
}

/** A spur accepts mounted devices but cannot host a side merge. */
export function hostGeom(host: PartInstance): BedGuardHost | null {
  const bed = bedOf(host)
  return bed && !bed.endJoinsOnly ? bed.guardHost(host) : null
}

// Opening and extent queries visit a pair in opposite orders. Share the cuts
// while both immutable placements are live, including pairs that miss.
type Pairs = WeakMap<PartInstance, readonly GuardCut[]>
let hosts = new WeakMap<PartInstance, Pairs>()
let openers = new WeakMap<PartInstance, GuardOpener>()
let revision = -1
const empty: readonly GuardCut[] = []

function pairsFor(host: PartInstance): Pairs {
  const current = registryRevision()
  if (revision !== current) {
    hosts = new WeakMap()
    openers = new WeakMap()
    revision = current
  }
  let pairs = hosts.get(host)
  if (!pairs) hosts.set(host, pairs = new WeakMap())
  return pairs
}

function opener(part: PartInstance): GuardOpener {
  const cached = openers.get(part)
  if (cached) return cached
  const bed = bedOf(part)
  const shape = bed?.mergeFaces(part)
  const row: GuardOpener = { ends: bed ? conveyorEndsOf(part) : guardPusherContacts(part) }
  if (shape) {
    const hw = shape.width / 2
    row.faces = [
      part.position[0], part.position[2], part.rotationY,
      shape.width, shape.slope, shape.spur ? 1 : 0,
      shape.faceX(-1, -hw), shape.faceX(1, -hw), shape.faceX(-1, hw), shape.faceX(1, hw),
    ]
  }
  openers.set(part, row)
  return row
}

function solve(host: PartInstance, frame: BedGuardHost, missing: PartInstance[], pairs: Pairs) {
  const belt = bedView(host, 'path')
  const path = belt ? beltProfile(belt).path : undefined
  const rise = path ? 0 : Math.tan(resolveInclineRad(host))
  const hits = rustGuardJunctions(host, frame, rise, path, missing.map(opener), GUARD_CONTACT_TOLERANCE, GUARD_CONTACT_HEIGHT)
  for (let i = 0; i < missing.length; i++) pairs.set(missing[i]!, hits.get(i) ?? empty)
}

/** Only the pairs containing a changed placement cross into Rust. */
export function hostCuts(host: PartInstance, frame: BedGuardHost, near: readonly PartInstance[]): GuardCut[] {
  const pairs = pairsFor(host)
  const endsOnly = bedOf(host)?.endJoinsOnly
  const missing: PartInstance[] = []
  for (const other of near) {
    if (other.id === host.id || pairs.has(other) || !isOpener(other)) continue
    if (endsOnly && isConveyorLike(other)) continue
    missing.push(other)
  }
  if (missing.length) solve(host, frame, missing, pairs)
  const result: GuardCut[] = []
  for (const other of near) {
    const cuts = pairs.get(other)
    if (cuts) for (const cut of cuts) result.push(cut)
  }
  return result
}

/** An extent query can also run on its own in the snap and layout tools. */
export function moverCuts(mover: PartInstance, host: PartInstance): readonly GuardCut[] {
  const pairs = pairsFor(host)
  const hit = pairs.get(mover)
  if (hit) return hit
  const frame = hostGeom(host)
  if (!frame) return empty
  solve(host, frame, [mover], pairs)
  return pairs.get(mover)!
}
