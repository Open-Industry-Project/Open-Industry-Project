// The running world's flow facts (core/flow/flowFacts.ts): what physically happened to the cargo, collected after every
// step from what the step already computed. It reads, never writes: the cargo rows come from the registry's per-step
// pose snapshot (the one the cull and the beam casts share), the beams from the hits tickBehaviors cast for the
// behaviors, the speeds from the bus. So it cannot move a body, and a run's fingerprint is the same with it or
// without it (bench-sim). SimWorld owns one; the worker ships what it collects on each posted frame (protocol.ts).
import type { FlowContact, FlowFactTracker, FlowOverlap, FlowThrough } from '../core/flow/flowFacts'
import type { ConveyorZones } from '../core/flow/conveyorSupport'
import { qApply, qConjugate } from '../core/rig/rigPose'
import type { BehaviorBus } from './behaviorBus'
import type { BodyHolds } from './bodyHolds'
import type { CargoRegistry } from './cargoRegistry'
import type { SensorRegistry } from './sensorRegistry'
import type { BehaviorRecord, LiveBox, StepClock } from './worldTypes'

export class SimFlowFacts {
  private readonly stationary = { key: {}, rows: [] }
  private speedRevision = -1
  private poseRevision = -1
  private seenReaders?: ReturnType<BehaviorBus['beamReaders']>
  private readonly isHeld: (id: number) => boolean
  private readonly touching: ((cargo: number, conveyor: string) => readonly FlowContact[]) | undefined

  constructor(
    readonly tracker: FlowFactTracker,
    private readonly cargo: CargoRegistry,
    private readonly boxes: readonly LiveBox[],
    private readonly holds: BodyHolds,
    private readonly sensors: SensorRegistry,
    private readonly bus: BehaviorBus,
    private readonly clock: StepClock,
    private readonly hz: number,
    /** what a cargo body touches, besides its conveyor's decks, the floor and cargo (cargoContacts.ts stallContacts) */
    contacts?: (box: LiveBox, conveyor: string) => FlowContact[],
    /** the solids just-spawned bodies start inside (cargoContacts.ts spawnOverlaps) */
    private readonly overlaps?: (boxes: readonly LiveBox[]) => Map<LiveBox, FlowOverlap[]>,
    /** what the bodies the sim moves directly reach into (drivenContacts.ts), asked after every step */
    private readonly driven?: () => FlowThrough[],
  ) {
    const holders = holds.holders
    this.isHeld = (id) => holders.has(id)
    this.touching = contacts && ((cargo, conveyor) => {
      const box = this.cargo.slots.get(cargo)
      return box ? contacts(box, conveyor) : []
    })
  }

  /** The drive reuses its command array. A change at the exit can leave the entry and all cargo poses unchanged. */
  setZoneSpeeds(b: BehaviorRecord, speeds?: number | number[]): void {
    const next = Array.isArray(speeds) ? speeds : undefined
    const prev = b.zoneSpeeds
    if (next?.length === prev?.length && !next?.some((v, i) => v !== prev![i])) return
    b.zoneSpeeds = next?.slice()
    this.speedRevision = -1
  }

  private readonly zones: ConveyorZones = {
    under: (part, x, z, bottom) => {
      const decks = this.bus.partIndex().byId.get(part)?.deckBodies
      if (!decks) return
      let zone = -1, gap = Infinity, nearest = Infinity
      for (let i = 0; i < decks.length; i++) {
        const deck = decks[i]!
        const [cx, cy, cz] = deck.position
        const [hx, hy, hz] = deck.shape[0]!.half
        const [lx, ly, lz] = qApply(qConjugate(deck.rotation), [x - cx, bottom - cy, z - cz])
        if (Math.abs(lx) > hx || Math.abs(lz) > hz) continue
        // Neighboring zones overlap at each hinge. Prefer the nearer center on an equal-height seam.
        const dy = Math.abs(ly - hy)
        const d2 = (x - cx) ** 2 + (z - cz) ** 2
        if (dy < gap || (dy === gap && d2 < nearest)) {
          zone = i
          gap = dy
          nearest = d2
        }
      }
      return zone < 0 ? undefined : { zone, gap }
    },
    speed: (part, zone) => {
      const speeds = this.bus.partIndex().byId.get(part)?.zoneSpeeds
      return speeds ? speeds[zone] ?? 0 : this.bus.conveyorSpeeds.get(part) ?? 0
    },
  }

  /** after tickBehaviors: the rows as the behaviors just sensed them, and the beams they were handed */
  step(): void {
    const boxes = this.boxes
    const n = boxes.length
    const rows = this.cargo.stepSnapshot()
    const readers = this.bus.beamReaders()
    const beamParts = readers === this.seenReaders ? this.bus.changedBeamReaders() : readers
    this.seenReaders = readers
    // Sinks remove rows in reverse. Close stalls in the same creation
    // order as a scan through the live body history.
    const removedIds = this.cargo.removedIds
    if (removedIds.length > 1) removedIds.sort((a, b) => a - b)
    const changes = this.cargo.changes.local
    const speed = this.holds.holders.size ? -1 : this.bus.speedRevision
    const stationary = speed >= 0 && speed === this.speedRevision && changes.revision === this.poseRevision + 1
      && !changes.full && !changes.length && !removedIds.length
    this.speedRevision = speed
    this.poseRevision = changes.revision
    this.tracker.step({
      t: this.clock.step / this.hz,
      count: n,
      bodies: boxes,
      changes: stationary ? undefined : changes,
      horizontal: this.cargo.horizontal,
      activeRows: stationary ? this.stationary : undefined,
      slots: this.cargo.slots.byRow, removedIds,
      poses: rows,
      isHeld: this.holds.holders.size ? this.isHeld : undefined,
      speeds: this.bus.conveyorSpeeds,
      zones: this.zones,
      ...(this.touching ? { touching: this.touching } : {}),
      beamRows: this.bus.partIndex().byId,
      beamPoint: this.beamPoint,
      beamParts,
    })
    if (this.driven) this.tracker.through(this.clock.step / this.hz, this.driven())
  }

  /** a part spawned the cargo rows from `fromRow` on (CargoFlow.fulfillSpawns appends them) */
  spawned(fromRow: number, partId: string): void {
    for (let i = fromRow; i < this.boxes.length; i++) this.tracker.noteOrigin(this.boxes[i]!.id, partId)
    if (!this.overlaps || fromRow >= this.boxes.length) return
    const t = this.clock.step / this.hz
    for (const [box, list] of this.overlaps(this.boxes.slice(fromRow))) {
      const p = box.body.position
      this.tracker.startedInside(box.id, t, [p[0], p[1], p[2]], box.kind, partId, list)
    }
  }

  /** a body is about to be culled below the world, at height y */
  culled(box: LiveBox, x: number, y: number, z: number): void {
    this.tracker.lost(box.id, this.clock.step / this.hz, x, y, z, box.partId)
  }

  /** a robot's job ended on a failed step (RobotHost.failed), the robot standing at `at` */
  robotFailed(part: string, at: readonly number[], message: string): void {
    this.tracker.failed(part, this.clock.step / this.hz, at, message)
  }

  private readonly beamPoint = (part: string, link: string, d: number): [number, number, number] | undefined => {
    // A curtain shares the reading of its nearest ray.
    const hits = this.bus.partIndex().byId.get(part)?.beamHits
    const e = this.sensors.beamsOf(part)?.find(b => b.name === link || (b.link === link && hits && hits[b.name] === hits[link]))
    if (!e) return
    return [e.origin[0] + e.dir[0] * d, e.origin[1] + e.dir[1] * d, e.origin[2] + e.dir[2] * d]
  }
}
