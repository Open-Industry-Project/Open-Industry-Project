// What each cargo body is touching, by name: the scene parts, other cargo and the floor its shape is within a few
// millimetres of. For a test run's cargo snapshots (test-project --cargo, run_test's `cargo`), where an author tuning
// a pusher or a transfer needs to know what a launched or tipped box was pressed against.
//
// A sleeping or pinned body may have no active solver contacts. For a
// snapshot or a stall, query the live shapes at their current poses.
import type { Body, RigidWorld } from './rigidWorld'
import type { FlowContact, FlowOverlap } from '../core/flow/flowFacts'
import type { LiveBox, PartGroup } from './worldTypes'

/** how far apart two shapes may be and still count as touching, m: resting contact sits within the collision margin */
export const TOUCH_GAP = 0.005
/** how far (m) a spawned body may reach into a solid before it counts as started inside it: more than a resting
 *  contact's overlap, less than any placement mistake worth naming */
const INSIDE_DEPTH = 0.005
export interface ContactSources {
  system: RigidWorld
  boxes: readonly LiveBox[]
  groups: ReadonlyMap<string, PartGroup>
  ground: readonly Body[]
  /** changes whenever `groups` or `ground` may hold other bodies (PartBodies.rev); the parts' owners are kept while it
   *  stands. Absent: they are made again on every call */
  rev?: number
  /** CargoRegistry.listRev changes on add, removal, join and split. */
  cargoRev?: number
}

/** What owns a body: a part (with its link when the part has several solids, and whether that link is a conveying
 *  deck), a cargo body, or the floor. */
export interface Owner {
  name: string
  part?: string
  link?: string
  deck?: boolean
  cargo?: boolean
}

const keptCargo = new WeakMap<readonly LiveBox[], { rev: number; owner: Map<number, Owner> }>()

/** The parts' and the floor's owners are kept between calls while
 *  `src.rev` stands, and the cargo's are filed on the first lookup. A part spawns cargo on many steps, and filing
 *  every body of a 4,000-part line for each spawn was a twentieth of the step. */
function ownerLookup(src: ContactSources): OwnerLookup {
  const parts = partOwners(src)
  let cargo: Map<number, Owner> | null = null
  return {
    get(key: number): Owner | undefined {
      if (cargo === null) {
        // Many boxes can stall together. Only ownership is shared, never the collision results.
        const kept = keptCargo.get(src.boxes)
        if (src.cargoRev !== undefined && kept?.rev === src.cargoRev) cargo = kept.owner
        else {
          cargo = new Map()
          for (const box of src.boxes) if (!cargo.has(box.key)) cargo.set(box.key, { name: `cargo ${box.id}`, cargo: true })
          if (src.cargoRev !== undefined) keptCargo.set(src.boxes, { rev: src.cargoRev, owner: cargo })
        }
      }
      return cargo.get(key) ?? parts.get(key)
    },
  }
}

/** a body's owner by its registry ID */
interface OwnerLookup {
  get(key: number): Owner | undefined
}

/** the parts' owners of each world's part groups, as of the rev they were made at */
const keptOwners = new WeakMap<ReadonlyMap<string, PartGroup>, { rev: number; owner: Map<number, Owner> }>()

/** the owners of every part's bodies and the floor's, by registry ID */
function partOwners(src: ContactSources): ReadonlyMap<number, Owner> {
  const kept = keptOwners.get(src.groups)
  if (src.rev !== undefined && kept !== undefined && kept.rev === src.rev) return kept.owner
  const owner = new Map<number, Owner>()
  for (const [partId, g] of src.groups) {
    for (const b of g.bodies) owner.set(b.id, { name: partId, part: partId })
    if (g.bodies.length < 2) continue
    for (const rig of g.rigs ?? []) {
      for (const rb of rig.bodies) owner.set(rb.body.id, { name: `${partId} (${rb.name})`, part: partId, link: rb.name })
    }
    for (const rec of g.behaviors ?? []) {
      rec.deckBodies?.forEach((b, i) => {
        const link = rec.deckLinks?.[i]
        if (link !== undefined) owner.set(b.id, { name: `${partId} (${link})`, part: partId, link, deck: true })
      })
    }
  }
  for (const b of src.ground) owner.set(b.id, { name: 'floor' })
  if (src.rev !== undefined) keptOwners.set(src.groups, { rev: src.rev, owner })
  return owner
}

/** A body found by the query, with how far (m) the two shapes overlap: negative while they stand apart. */
/** An authored product can appear in a part group. Its body travels as cargo
 * and must never count as a machine that a driven link passed through. */
export function solidOwners(src: ContactSources) {
  const parts = partOwners(src)
  let solids: Map<number, Owner> | undefined
  for (const box of src.boxes) if (parts.has(box.key)) (solids ??= new Map(parts)).delete(box.key)
  return solids ?? parts
}

interface Hit {
  owner: Owner
  depth: number
}

/** The owners of every body within TOUCH_GAP of each of `boxes`' shapes, where it stands, measured by the rounded
 *  shapes first and then by the authored box faces. */
function collide(src: ContactSources, boxes: readonly LiveBox[], scope: 'all' | 'solids', each: (box: LiveBox, hits: Hit[]) => void): void {
  const owner = ownerLookup(src)
  for (const box of boxes) {
    const hits: Hit[] = []
    for (const h of src.system.contacts(box.body.id, TOUCH_GAP, 'authored')) {
      const other = owner.get(h.id) ?? UNNAMED
      if (scope !== 'solids' || !other.cargo) hits.push({ owner: other, depth: -h.distance })
    }
    each(box, hits)
  }
}

const UNNAMED: Owner = { name: 'an unnamed body' }

export function cargoContacts(src: ContactSources): Map<number, string[]> {
  const out = new Map<number, string[]>()
  collide(src, src.boxes, 'all', (box, hits) => out.set(box.id, [...new Set(hits.map((h) => h.owner.name))].sort()))
  return out
}

/** The parts one cargo body touches other than `conveyor`'s decks (or `conveyor` itself when it is one solid), the
 *  floor and other cargo, for a stall's flow fact (FlowStepInput.touching). Asked when a body starts to stall. */
export function stallContacts(src: ContactSources, box: LiveBox, conveyor: string): FlowContact[] {
  const out: FlowContact[] = []
  // Give Rust the common single support. A multi-deck machine can
  // still return other decks or a guide. Apply the same owner rule below.
  const group = src.groups.get(conveyor)
  const rec = group?.behaviors?.[0]
  const deck = group?.bodies.length === 1 ? group.bodies[0] : rec?.deckLinks?.[0] !== undefined ? rec.deckBodies?.[0] : undefined
  const hits = src.system.contacts(box.body.id, TOUCH_GAP, 'authored', deck?.id)
  if (!hits.length) return out
  const owner = ownerLookup(src)
  const seen = new Set<string>()
  for (const hit of hits) {
    const h = owner.get(hit.id)
    if (h?.part === undefined) continue
    if (h.part === conveyor && (h.deck || h.link === undefined)) continue
    if (seen.has(h.name)) continue
    seen.add(h.name)
    out.push(h.link === undefined ? { part: h.part } : { part: h.part, link: h.link })
  }
  return out.sort((a, b) => (a.part === b.part ? (a.link ?? '').localeCompare(b.link ?? '') : a.part.localeCompare(b.part)))
}

/** The solids other than cargo that `boxes` (just spawned) reach more than INSIDE_DEPTH into, by body: each body is
 *  asked once, though a spawned unit load's pieces share one. The deepest overlap per solid is kept. Asked when a part spawns. */
export function spawnOverlaps(src: ContactSources, boxes: readonly LiveBox[]): Map<LiveBox, FlowOverlap[]> {
  const out = new Map<LiveBox, FlowOverlap[]>()
  const seen = new Set<number>()
  const once = boxes.filter((b) => !seen.has(b.key) && (seen.add(b.key), true))
  if (once.length === 0) return out
  collide(src, once, 'solids', (box, hits) => {
    const deepest = new Map<string, FlowOverlap>()
    for (const { owner: h, depth } of hits) {
      if (h === UNNAMED || depth <= INSIDE_DEPTH) continue
      const prev = deepest.get(h.name)
      if (prev && prev.depth >= depth) continue
      deepest.set(h.name, h.part === undefined ? { floor: true, depth } : h.link === undefined ? { part: h.part, depth } : { part: h.part, link: h.link, depth })
    }
    if (deepest.size > 0) out.set(box, [...deepest.values()])
  })
  return out
}
