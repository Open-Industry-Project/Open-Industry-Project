import { RigidWorld } from './rigidWorld'
import type { FlowFactTracker } from '../core/flow/flowFacts'
import type { BodyHolder, ContactModule, LiveBox, PartGroup, StepClock, UnitLoad } from './worldTypes'
import type { ZoneWatches } from './zoneWatches'
import { physicsCapacity, type PhysicsRegion } from './physicsStep'
import { spawnOverlaps, stallContacts } from './cargoContacts'
import { PartBodies } from './partBodies'
import { PartExecution } from './partExecution'
import { ConveyorSeams } from './conveyorSeams'
import { BodyHolds } from './bodyHolds'
import { CargoFlow } from './cargoFlow'
import { CargoRegistry } from './cargoRegistry'
import { ConveyorFacets } from './conveyorFacets'
import { DrivenContacts } from './drivenContacts'
import { SimFlowFacts } from './flowFacts'
import { PilotCapsule } from './pilotCapsule'
import { RigDriver } from './rigDriver'
import { SensorRegistry } from './sensorRegistry'
import { LoadCells } from './loadCells'

type ContactHost = Pick<ConstructorParameters<typeof PartExecution>[0], 'bus' | 'phaseMs' | 'scriptMsByPart' | 'worstScriptCall'> & {
  clock: StepClock
  hz: number
  dt: number
  rigMsByPart: Map<string, number>
  zones: ZoneWatches
  tracker?: FlowFactTracker
}

export interface ContactOptions {
  physicsRegion?: PhysicsRegion
  benchRaw?: boolean
  benchReferenceSensors?: boolean
  wakeAllParts?: boolean
  castAllBeams?: boolean
}

/** A compiled line needs no contact tables, bodies or worker pool until
 * the first unsupported interaction. The run keeps its clock and logs. */
export class ContactWorld {
  readonly system: RigidWorld
  readonly facets: ConveyorFacets
  readonly seams: ConveyorSeams
  readonly cargo: CargoRegistry
  readonly holds: BodyHolds
  readonly boxes: readonly LiveBox[]
  readonly units: ReadonlySet<UnitLoad>
  readonly holders: ReadonlyMap<number, BodyHolder>
  readonly rigDriver: RigDriver
  readonly sensors: SensorRegistry
  readonly loadCells: LoadCells
  readonly bodies: PartBodies
  readonly partGroups: ReadonlyMap<string, PartGroup>
  readonly flow: CargoFlow
  readonly flowFacts: SimFlowFacts | null
  readonly driven: DrivenContacts | null
  readonly pilot: PilotCapsule
  readonly parts: PartExecution
  readonly region?: (dt: number) => void

  constructor(module: ContactModule, partCount: number, private readonly host: ContactHost, opts: ContactOptions) {
    const benchRaw = opts.benchRaw === true

    const capacity = physicsCapacity(partCount)
    this.system = new RigidWorld(module, benchRaw, { reserve: Math.min(capacity.bodies, partCount * 3) })
    this.facets = new ConveyorFacets(this.system, { benchRaw, capacity: capacity.facets })
    this.bodies = new PartBodies(this.system, this.facets)
    this.seams = new ConveyorSeams(this.system)
    this.partGroups = this.bodies.groups
    // The run-time owners, wired to each other through the narrow parts they need. None makes a physics body as it
    // is constructed (the cargo snapshot and the pilot's capsule come on first use), so their order here is only
    // the order of their dependencies. The cargo list is the registry's to fill; the holds, sensors, rigs and flow
    // read it, and so does everything here (`boxes`).
    const boxes: LiveBox[] = []
    this.holds = new BodyHolds(this.system, boxes, this.partGroups,
      (id, pos, rot) => this.cargo.placeBody(id, pos, rot), box => this.cargo.relayer(box), (box, tool) => this.cargo.takeMotion(box, tool))
    this.pilot = new PilotCapsule(this.system)
    this.cargo = new CargoRegistry(this.system, host.clock, host.hz, boxes, this.holds, this.partGroups)
    const nativeSensing = host.bus.mode === 'indexed' && !opts.benchReferenceSensors && !opts.castAllBeams && !opts.wakeAllParts
    this.sensors = new SensorRegistry(this.cargo, boxes, this.holds, this.pilot, host.clock, host.hz, host.zones, nativeSensing)
    if (this.sensors.native) host.bus.schedule.beams = this.sensors.native
    this.loadCells = new LoadCells(this.system, this.cargo, boxes, this.holds, host.dt)
    this.rigDriver = new RigDriver(this.system, this.cargo, this.holds, this.sensors, host.rigMsByPart,
      host.bus.mode === 'indexed', picked => this.flow.gripTargets(picked))
    this.flow = new CargoFlow(this.cargo, boxes, this.holds, this.sensors, this.rigDriver.rigs, this.partGroups, host.clock, host.hz)
    const contactSources = () => this.contactSources()
    this.driven = !host.tracker ? null : new DrivenContacts(contactSources, this.rigDriver.moved, this.holds, boxes)
    const driven = this.driven
    this.flowFacts = !host.tracker ? null : new SimFlowFacts(host.tracker, this.cargo, boxes, this.holds, this.sensors, host.bus, host.clock, host.hz,
            (box, conveyor) => stallContacts(contactSources(), box, conveyor), (spawned) => spawnOverlaps(contactSources(), spawned),
            driven ? () => driven.hits() : undefined)
    const region = opts.physicsRegion?.({
      cargo: this.cargo, motion: this.cargo.motion, boxes,
      held: id => this.holds.holders.has(id), bus: host.bus,
    })
    this.region = region && this.cargo.motion.bind(region)
    this.parts = new PartExecution({
      bus: host.bus, facets: this.facets, sensors: this.sensors, loadCells: this.loadCells, rigDriver: this.rigDriver,
      pilot: this.pilot, cargo: this.cargo, flow: this.flow, flowFacts: this.flowFacts, bodyInterface: this.system,
      wakeAllParts: opts.wakeAllParts === true, castAllBeams: opts.castAllBeams === true,
      phaseMs: host.phaseMs, scriptMsByPart: host.scriptMsByPart, worstScriptCall: host.worstScriptCall,
    })
    this.boxes = boxes
    this.units = this.cargo.units
    this.holders = this.holds.holders
  }

  contactSources() {
    return {
      system: this.system, boxes: this.boxes, groups: this.bodies.groups, ground: this.bodies.ground,
      rev: this.bodies.rev, cargoRev: this.cargo.listRev,
    }
  }

  dispose(): void {
    this.cargo.removeAll()
    this.pilot.remove()
    this.bodies.destroyAll()
    this.facets.clear()
    this.host.bus.destroyAll()
    this.rigDriver.clear() // bodies are torn down via their part group; just drop the stale refs
    this.sensors.clear()
    this.loadCells.clear()
    this.host.bus.plan.dispose()
    this.cargo.dispose()
    this.system.dispose()
  }
}
