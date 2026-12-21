import type { RigidWorld } from './rigidWorld'
import type { Vec3 } from '../core/rig/rigPose'
import type { BehaviorBus } from './behaviorBus'
import type { CargoFlow } from './cargoFlow'
import type { CargoRegistry } from './cargoRegistry'
import type { ConveyorFacets } from './conveyorFacets'
import { deviceSpec } from './embeddedBehavior'
import type { FactoryLine } from './physicsStep'
import type { PartBodies } from './partBodies'
import type { RigDriver } from './rigDriver'

interface ContactHost {
  bodies: Pick<RigidWorld, 'velocity'>
  bus: BehaviorBus
  facets: Pick<ConveyorFacets, 'syncPart'>
  cargo: Pick<CargoRegistry, 'restoreRows' | 'createDynamicBox' | 'slots' | 'lifecycle'>
  flow: Pick<CargoFlow, 'restoreCompletions'>
  parts: Pick<PartBodies, 'adoptBox'>
  rigs: Pick<RigDriver, 'drive'>
}

/** Switch at the current tick. Every surviving case keeps its public id,
 * birth time and momentum, including when a feed or sink just ran. */
export function transferLine(line: FactoryLine, host: ContactHost): number[] {
  const { spec, frame, products, before, drives, cargo, controls } = line.handoff()
  const { bus } = host
  const records = bus.partIndex().byId
  bus.restoreImage(frame)
  let counter = 0
  for (let i = 0; i < spec.belts.length; i++) {
    const { id, drive } = spec.belts[i]!
    const b = records.get(id)!
    const speed = drives.speeds[i]!
    bus.plan.restoreDrive(b, speed)
    bus.setConveyorSpeed(id, speed, drives.motion[i])
    if (drive.encoder) b.counter = bus.counters.restoreDistance(drives.counters[counter++]!)
    host.facets.syncPart(b)
  }
  for (let i = 0; i < spec.spawners.length; i++) {
    const { id } = spec.spawners[i]!
    const feed = deviceSpec(records.get(id)!.handle)?.feed
    if (!feed) throw Error('Expected a case feed on ' + id)
    const { armed, paused, remaining, spawned, used } = cargo.feeds[i]!
    Object.assign(feed.state, { armed, paused, remaining, spawned })
    if (used) bus.use(id)
  }
  for (let i = 0; i < spec.sinks.length; i++) {
    const { id } = spec.sinks[i]!
    const op = deviceSpec(records.get(id)!.handle)?.ops[0]
    if (op?.kind !== 'despawner') throw Error('Expected an outlet on ' + id)
    bus.plan.devices.restoreSink(op, cargo.outlets[i]!)
  }

  if (controls) for (const id of controls) bus.use(id)
  if (spec.stops?.length) {
    for (const [i, stop] of spec.stops.entries()) {
      const b = records.get(stop.id)!
      const op = deviceSpec(b.handle)?.ops[0]
      if (op?.kind !== 'jointActuator') throw Error('Expected a blade stop on ' + stop.id)
      const { position, latch, used } = drives.stops[i]!
      bus.plan.devices.schedule.restoreMotion(op, position, latch)
      if (used) bus.use(stop.id)
      b.joints = frame.joints?.[stop.id]
    }
  }
  if (spec.stops?.length || controls) host.rigs.drive(false)
  host.flow.restoreCompletions(cargo.completed, cargo.cycleSeconds)
  const linear: Vec3 = [0, 0, 0], angular: Vec3 = [0, 0, 0]
  host.cargo.restoreRows(frame.ids, cargo.spawned, i => {
    const b = cargo.bodies[i]!, feed = products.sources[b.feed]!
    const key = products.keys[b.feed]!
    const own = { key, product: feed.product, params: products.shapeRefs[key]!.params }
    // On a declined step the published columns may be partially overwritten.
    // The parts phase has already sampled the exact pre-solve poses.
    const p = before ?? frame.positions, q = before ?? frame.quats
    const a = before ? 7 * i : 3 * i, r = before ? a + 3 : 4 * i
    const id = host.cargo.createDynamicBox(p[a]!, p[a + 1]!, p[a + 2]!, b.hx, b.hy, b.hz,
      [q[r]!, q[r + 1]!, q[r + 2]!, q[r + 3]!], feed.mass, feed.friction, b.kind, b.partId, feed.color, own)
    if (id < 0) return id
    if (b.partId) host.parts.adoptBox(b.partId, id)
    const box = host.cargo.slots.get(id)!
    box.spawnTime = b.born
    host.cargo.lifecycle.wasm.life_arrive(id, b.born)
    line.writeVelocity(i, linear, angular)
    host.bodies.velocity(box.body.id, linear, angular)
    return id
  })
  return cargo.pinned
}
