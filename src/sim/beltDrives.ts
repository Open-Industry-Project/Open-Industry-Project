import type { ConveyorMotion } from '../core/frame'
import type { SignalImage, SignalValue } from '../core/signalImage'
import type { ProjectSpec } from './beltProject'
import { beltStops } from './beltStops'
import { DriveBatch } from './driveBatch'
import { conveyorMotion } from './driveOutput'
import { FactoryKernel } from './factoryKernel'
import { PartSignals } from './partSignals'
import { TravelArena } from './travelCount'

type Tags = Record<string, SignalValue>

/** Bind the same drive rows as Play. The feed interlocks read the previous
 * speeds before the new commands reach the physics and flow readers. */
export function beltDrives({ belts, spawners, sinks, stops: blades }: ProjectSpec) {
  const signals = new PartSignals()
  const stops = beltStops(blades)
  const devices = stops.schedule
  const batch = new DriveBatch()
  const kernel = new FactoryKernel()
  const speeds = new Float64Array(belts.length)
  const motion = Array<ConveyorMotion | undefined>(belts.length).fill(undefined)
  const index = new Map(belts.map(({ id }, i) => [id, i]))
  const gates = new Int32Array(spawners.length)
  const feedSlots = new Set<number>()
  const interlocks = Int32Array.from(spawners, s => s.conveyor ? index.get(s.conveyor) ?? -1 : -1)
  const linked = new Uint8Array(belts.length)
  for (const i of interlocks) if (i >= 0) linked[i] = 1
  let interlockChanged = false
  const outletGates = new Int32Array(sinks.length)
  const travel = new TravelArena()
  const counters = belts.flatMap(({ drive }, i) => drive.encoder
    ? [{ i, binding: travel.allocate(), ask: { ...drive.encoder, speed: 0 } }] : [])
  batch.reconcile(belts.map(b => b.drive), belts.map((_, i) => i))
  let driven: Record<string, true> = Object.create(null)
  let inputs: Tags = {}
  let bound: SignalImage | undefined

  function latch() {
    signals.latch(inputs)
    const { image, changed } = signals
    if (bound !== image) {
      kernel.bind(image, devices, batch)
      if (blades) devices.bind(image, driven)
      batch.bind(undefined, image, driven)
      feedSlots.clear()
      for (let i = 0; i < spawners.length; i++) {
        const tag = spawners[i]!.runTag
        gates[i] = driven[tag] ? image.slot(tag) : -1
        if (gates[i]! >= 0) feedSlots.add(gates[i]!)
      }
      for (let i = 0; i < sinks.length; i++) {
        const tag = sinks[i]!.op.tag
        outletGates[i] = tag ? image.slot(tag) : -1
      }
      bound = image
      return true
    }
    let feedsChanged = false
    for (const slot of changed) {
      batch.signalChanged(slot)
      if (blades) devices.signalChanged(undefined, slot)
      if (feedSlots.has(slot)) feedsChanged = true
    }
    return feedsChanged
  }

  function advance(time: number, dt: number, writable: () => Tags) {
    interlockChanged = false
    const changed = batch.pending > 0
    if (blades) stops.prepare()
    if (changed || devices.pending) kernel.advance(devices, batch, dt)
    if (blades) stops.publish()
    if (changed) {
      const { ramp } = batch.ir
      for (let i = 0; i < belts.length; i++) {
        const { drive } = belts[i]!
        const row = ramp[i]!
        const v = batch.outputs.speed(row)
        const previous = speeds[i]!
        if (linked[i] && (v === 0) !== (previous === 0)) interlockChanged = true
        if (v !== previous) motion[i] = conveyorMotion(motion[i], previous, v, time)
        speeds[i] = v
        if (drive.running || drive.velocity) batch.outputs.tags(row, drive, writable())
      }
    }
    for (const { i, binding, ask } of counters) {
      ask.speed = speeds[i]!
      travel.command(binding, ask, dt, writable())
    }
    return changed
  }

  function declare(tags: string[]) {
    driven = Object.create(null)
    for (const tag of tags) driven[tag] = true
    signals.declare(tags)
  }

  function capture() {
    return { declared: Object.keys(driven), stops: stops.capture(), inputs: { ...inputs },
      speeds: speeds.slice(), motion: motion.slice(), ramps: batch.ir.speed.slice(),
      counters: counters.map(({ binding }) => travel.snapshot(binding)) }
  }

  function restore(saved: ReturnType<typeof capture>) {
    declare(saved.declared)
    stops.restore(saved.stops)
    inputs = { ...saved.inputs }
    speeds.set(saved.speeds)
    for (let i = 0; i < motion.length; i++) motion[i] = saved.motion[i]
    // The next latch rebinds and wakes every ramp. Start each at its
    // saved speed so that tick can apply a changed controller command.
    batch.ir.speed.set(saved.ramps)
    batch.outputs.sample(batch.ir, batch.drives, batch.ir.first.length)
    for (let i = 0; i < counters.length; i++) {
      const counter = counters[i]!
      travel.release(counter.binding)
      counter.binding = travel.restoreDistance(saved.counters[i]!)
    }
  }

  return {
    latch, advance, speeds, motion, stops, declare, capture, restore,
    readout(i: number, values: Record<string, number | boolean>) {
      return batch.outputs.readout(batch.ir.ramp[i]!, batch.drives[i]!, values)
    },
    get interlockChanged() { return interlockChanged },
    blocked(i: number) {
      const slot = outletGates[i]!
      return slot >= 0 && signals.image.numeric(slot) !== 0
    },
    inputs(tags: Tags) { inputs = tags },
    inputsNow: () => inputs,
    drivenNow: () => driven,
    high(tag: string) { return signals.image.numeric(signals.image.slot(tag)) !== 0 },
    enabled(feed: number) {
      const gate = gates[feed]!, belt = interlocks[feed]!
      return (gate < 0 || signals.image.numeric(gate) !== 0) && (belt < 0 || speeds[belt] !== 0)
    },
    get(id: string) {
      const slot = index.get(id)
      return slot === undefined ? undefined : speeds[slot]
    },
    dispose() { kernel.dispose() },
  }
}
