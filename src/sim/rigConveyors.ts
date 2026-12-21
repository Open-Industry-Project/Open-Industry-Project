import type { Body } from './rigidWorld'
import { conveyorSurfaceFriction } from '../core/conveyor/conveyorFriction'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { motionTrig } from '../core/motionTrig'
import { subPosedLinkNames, type RigGeometry } from '../core/parts/partPackage'
import { partRootQuat, partTilted } from '../core/rig/partRoot'
import { arrayInstanceDeltas, linkHalfExtents, qApply, qMul, rigWorldPoses, type RigParams } from '../core/rig/rigPose'
import type { SdkPart } from '../core/types'
import type { BehaviorBus } from './behaviorBus'
import { DECK_AXES } from './conveyorContacts'
import { deckCurves, type DeckPose } from './deckCurve'
import { hasLinearSurfaceDrive } from './embeddedBehavior'
import type { PartBodies } from './partBodies'
import { linkMovesAtRuntime } from './rigBuild'
import type { BehaviorRecord, RigBody } from './worldTypes'

type DeckBodies = Pick<PartBodies, 'addKinematicBoxQuat' | 'addStaticBox' | 'addStaticBoxQuat' | 'registerConveyorBody'>

/** A conveying link owns both a body and the surface command applied to its top face.
 * The rig driver reposes moving decks. The others can share a fixed curve. */
export function attachRigConveyors(factory: DeckBodies, bus: Pick<BehaviorBus, 'setConveyorSpeed'>, rec: BehaviorRecord,
  part: SdkPart, geo: RigGeometry, scale: number, bodies: RigBody[], inclineRad = 0, behaviorSource?: string): Map<string, Body> {
  const built = new Map<string, Body>()
  const decks = geo.links.filter((l) => l.conveys && (l.shape.kind === 'box' || (l.shape.kind === 'frame' && typeof l.collision === 'object')))
  if (decks.length === 0) return built
  const partQuat = partRootQuat(part)
  const tilted = partTilted(part)
  const rest = rigWorldPoses(geo, {}, undefined, scale, part.params as RigParams, inclineRad)
  const tan = inclineRad !== 0 ? { x: motionTrig.cos(inclineRad), y: motionTrig.sin(inclineRad) } : undefined
  const friction = conveyorSurfaceFriction(part) // its friction param's grip, else its declared surface's
  const subPosed = subPosedLinkNames(behaviorSource)
  const curvePoses: (DeckPose | null)[] = []
  for (const link of decks) {
    const lp = rest.get(link.name)
    if (!lp) continue
    // Each carrier in a posable array has its own velocity and pose.
    if (link.array?.posable) {
      const he = linkHalfExtents(link, part.params as RigParams)
      const copies: NonNullable<BehaviorRecord['copyDecks']>[number] = { link: link.name, entries: [], bodies: [], was: [] }
      const dq = qMul(partQuat, lp.quat) // the row's world orientation
      const wp = qApply(partQuat, lp.pos)
      arrayInstanceDeltas(link.array, part.params as RigParams, undefined, link.showParam).forEach((delta, i) => {
        const d = qApply(dq, delta)
        const body = factory.addKinematicBoxQuat(he[0], he[1], he[2], [part.position[0] + wp[0] + d[0], part.position[1] + wp[1] + d[1], part.position[2] + wp[2] + d[2]], dq, friction)
        const entry: Extract<ConveyorEntry, { kind: 'linear' }> = { kind: 'linear', vx: 0, vy: 0, vz: 0 }
        factory.registerConveyorBody(body, [entry], DECK_AXES)
        copies.entries.push(entry)
        copies.bodies.push(body)
        copies.was.push(false)
        bodies.push({ name: link.name, body, id: body.id, instance: i, rest: delta })
      })
      ;(rec.copyDecks ??= []).push(copies)
      continue
    }
    const wp = qApply(partQuat, lp.pos)
    const he = linkHalfExtents(link, part.params as RigParams) // resolved box half-extents (C-paramgeo aware)
    const cx = part.position[0] + wp[0], cy = part.position[1] + wp[1], cz = part.position[2] + wp[2]
    const dq = qMul(partQuat, lp.quat) // world deck orientation: part yaw ∘ bed tilt
    // A raised deck must lift its load as well as carry it along the top face.
    const jointDriven = linkMovesAtRuntime(geo, link.name, subPosed)
    const turned = tilted || Math.abs(lp.quat[0]) > 1e-9 || Math.abs(lp.quat[1]) > 1e-9 || Math.abs(lp.quat[2]) > 1e-9
    const body = jointDriven
      ? factory.addKinematicBoxQuat(he[0], he[1], he[2], [cx, cy, cz], dq, friction)
      : tan || turned
        ? factory.addStaticBoxQuat(he[0], he[1], he[2], cx, cy, cz, { x: dq[0], y: dq[1], z: dq[2], w: dq[3] }, friction)
        : factory.addStaticBox(he[0], he[1], he[2], cx, cy, cz, part.rotationY, friction)
    // A mounted drive's quaternion already includes the incline. Explicit
    // world velocity commands and transfer devices keep their own direction.
    if (jointDriven && decks.length === 1 && hasLinearSurfaceDrive(rec.handle)) rec.movingDeck = true
    const entry: ConveyorEntry = { kind: 'linear', vx: 0, vy: 0, vz: 0, ...(tan && !rec.movingDeck ? { tan } : {}) }
    factory.registerConveyorBody(body, [entry], DECK_AXES)
    ;(rec.conveyorEntries ??= []).push(entry)
    ;(rec.deckBodies ??= []).push(body)
    ;(rec.deckLinks ??= []).push(link.name)
    curvePoses.push(jointDriven ? null : { c: [cx, cy, cz], q: dq, hx: he[0] })
    built.set(link.name, body)
    if (jointDriven) bodies.push({ name: link.name, body, id: body.id })
  }
  const curves = deckCurves(curvePoses)
  if (curves.some((c) => c !== null)) rec.deckCurves = curves
  // Interlocked feeds must see a stopped belt until the first command.
  bus.setConveyorSpeed(part.id, 0)
  return built
}
