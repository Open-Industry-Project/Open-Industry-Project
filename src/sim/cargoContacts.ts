// What each cargo body is touching, by name: the scene parts, other cargo and the floor its shape is within a few
// millimetres of. For a test run's cargo snapshots (test-project --cargo, run_test's `cargo`), where an author tuning
// a pusher or a transfer needs to know what a launched or tipped box was pressed against.
//
// Run only when a snapshot is taken, never per step: each body's own shape is collided, where it stands, against the
// world (the narrow phase). Jolt's contact record (WereBodiesInContact) is not used: a sleeping or pinned body keeps
// no contacts, so a box lying on the floor would read as touching nothing. A stall's flow fact asks the same of one
// body when it stops (stallContacts), to name the solid that holds it back.

import type Jolt from 'jolt-physics'
import type { FlowContact } from '../core/flow/flowFacts'
import type { JoltModule, LiveBox, PartGroup } from './worldTypes'

/** how far apart two shapes may be and still count as touching, m: resting contact sits within the collision margin */
const TOUCH_GAP = 0.005

export interface ContactSources {
  system: Jolt.PhysicsSystem
  boxes: readonly LiveBox[]
  groups: ReadonlyMap<string, PartGroup>
  ground: readonly Jolt.Body[]
}

/** What owns a body: a part (with its link when the part has several solids, and whether that link is a conveying
 *  deck), a cargo body, or the floor. */
interface Owner {
  name: string
  part?: string
  link?: string
  deck?: boolean
  cargo?: boolean
}

/** every body's owner by its BodyID bits. Cargo is named by its frame id, as the snapshot rows are, even when an
 *  authored cargo part files its body; a joined unit load's pieces share one body, named by its first piece */
function owners(src: ContactSources): Map<number, Owner> {
  const owner = new Map<number, Owner>()
  for (const [partId, g] of src.groups) {
    for (const b of g.bodies) owner.set(b.GetID().GetIndexAndSequenceNumber(), { name: partId, part: partId })
    if (g.bodies.length < 2) continue
    for (const rig of g.rigs ?? []) {
      for (const rb of rig.bodies) owner.set(rb.body.GetID().GetIndexAndSequenceNumber(), { name: `${partId} (${rb.name})`, part: partId, link: rb.name })
    }
    for (const rec of g.behaviors ?? []) {
      rec.deckBodies?.forEach((b, i) => {
        const link = rec.deckLinks?.[i]
        if (link !== undefined) owner.set(b.GetID().GetIndexAndSequenceNumber(), { name: `${partId} (${link})`, part: partId, link, deck: true })
      })
    }
  }
  for (const b of src.ground) owner.set(b.GetID().GetIndexAndSequenceNumber(), { name: 'floor' })
  for (const box of src.boxes) if (!owner.has(box.key) || !owner.get(box.key)!.cargo) owner.set(box.key, { name: `cargo ${box.id}`, cargo: true })
  return owner
}

/** The owners of every body within TOUCH_GAP of each of `boxes`' shapes, where it stands. */
function collide(J: JoltModule, src: ContactSources, boxes: readonly LiveBox[], owner: ReadonlyMap<number, Owner>, each: (box: LiveBox, hits: Owner[]) => void): void {
  const settings = new J.CollideShapeSettings()
  settings.mMaxSeparationDistance = TOUCH_GAP
  const scale = new J.Vec3(1, 1, 1)
  const offset = new J.RVec3(0, 0, 0)
  const anyBroadPhase = new J.BroadPhaseLayerFilter()
  const anyObject = new J.ObjectLayerFilter()
  const anyShape = new J.ShapeFilter()
  const query = src.system.GetNarrowPhaseQuery()
  try {
    for (const box of boxes) {
      const collector = new J.CollideShapeAllHitCollisionCollector()
      const notSelf = new J.IgnoreSingleBodyFilter(box.body.GetID())
      query.CollideShape(box.body.GetShape(), scale, box.body.GetCenterOfMassTransform(), settings, offset, collector, anyBroadPhase, anyObject, notSelf, anyShape)
      const hits: Owner[] = []
      for (let i = 0; i < collector.mHits.size(); i++) hits.push(owner.get(collector.mHits.at(i).mBodyID2.GetIndexAndSequenceNumber()) ?? UNNAMED)
      J.destroy(notSelf)
      J.destroy(collector)
      each(box, hits)
    }
  } finally {
    J.destroy(settings)
    J.destroy(scale)
    J.destroy(offset)
    J.destroy(anyBroadPhase)
    J.destroy(anyObject)
    J.destroy(anyShape)
  }
}

const UNNAMED: Owner = { name: 'an unnamed body' }

/** By cargo frame id: what that body touches, as part ids, `cargo <id>` and `floor`, sorted. A rig part with more
 *  than one solid is named with the link touched, `<part id> (<link>)`: a load jammed in a machine of sixty
 *  collision boxes is otherwise found by listing every box. A body touching nothing has an empty list. */
export function cargoContacts(J: JoltModule, src: ContactSources): Map<number, string[]> {
  const out = new Map<number, string[]>()
  collide(J, src, src.boxes, owners(src), (box, hits) => out.set(box.id, [...new Set(hits.map((h) => h.name))].sort()))
  return out
}

/** The parts one cargo body touches other than `conveyor`'s decks (or `conveyor` itself when it is one solid), the
 *  floor and other cargo, for a stall's flow fact (FlowStepInput.touching). Asked when a body starts to stall, which
 *  is rare, so the owner table is built for the call. */
export function stallContacts(J: JoltModule, src: ContactSources, box: LiveBox, conveyor: string): FlowContact[] {
  const out: FlowContact[] = []
  const seen = new Set<string>()
  collide(J, src, [box], owners(src), (_, hits) => {
    for (const h of hits) {
      if (h.part === undefined || h.cargo) continue
      if (h.part === conveyor && (h.deck || h.link === undefined)) continue
      if (seen.has(h.name)) continue
      seen.add(h.name)
      out.push(h.link === undefined ? { part: h.part } : { part: h.part, link: h.link })
    }
  })
  return out.sort((a, b) => (a.part === b.part ? (a.link ?? '').localeCompare(b.link ?? '') : a.part.localeCompare(b.part)))
}
