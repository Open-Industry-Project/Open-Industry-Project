import { phase, TestSchedule } from '../core/observationModule'
import { FaultInjector, isTestText, type ResolvedFault, type TestInput } from '../core/project/projectTest'
import type { SignalImage, SignalReader, SignalValue } from '../core/signalImage'
import type { PlcWorldPort } from './plcHost'

type Tags = Record<string, SignalValue>
const empty: Tags = Object.freeze({})

/** Extra slots can also supply inputs that have no physical writer. The
 * binding lasts until the next override or a change to the device layout. */
function withInputs(source: SignalImage, values: Tags): SignalReader {
  const first = source.names.length
  const held = Object.keys(values)
  const slots = new Map(held.map((key, i) => [key, first + i]))
  return {
    get revision() { return source.revision },
    bind: names => Int32Array.from(names, name => slots.get(name) ?? source.slot(name)),
    read: slot => slot < first ? source.read(slot) : values[held[slot - first]!],
    capture() {
      const snapshot = source.capture()
      return () => ({ ...snapshot(), ...values })
    },
  }
}

type Devices = Pick<PlcWorldPort, 'stepCount' | 'behaviorTagWrites' | 'setBehaviorInputTags'> & {
  behaviorSignals(): SignalImage | undefined
}

/** Test stimuli persist on both sides of the wire. Faults override them
 * on just one side and can hold the value seen at the start of a fault. */
export class ProjectTestBus implements PlcWorldPort {
  private readonly faults: FaultInjector
  overlay = empty
  faultToPlc = empty
  private faultToPart = empty
  private toPlc = empty
  private toPart = empty
  private source?: SignalImage
  private reader?: SignalReader
  private outputs = empty
  private applied?: Tags

  constructor(private readonly world: Devices, private readonly inputs: readonly TestInput[], faults: readonly ResolvedFault[],
    private readonly schedule = new TestSchedule()) {
    schedule.queue(phase.input, inputs)
    this.faults = new FaultInjector(faults)
    // A status bit can have an idle value before the first fault.
    const times = new Set<number>()
    if (faults.length) times.add(0)
    for (const { fault } of faults) {
      times.add(fault.at)
      if (fault.until !== undefined) times.add(fault.until)
    }
    schedule.queue(phase.fault, [...times].map(at => ({ at })))
  }

  get stepCount() { return this.world.stepCount }

  advance(time: number) {
    let input = this.schedule.due(phase.input, time)
    const changed = this.schedule.due(phase.fault, time) >= 0
    if (input < 0 && !changed) return
    if (input >= 0) {
      const overlay = this.overlay = { ...this.overlay }
      do {
        const { tag, value } = this.inputs[input]!
        overlay[tag] = isTestText(value) ? value.text : value
        input = this.schedule.due(phase.input, time)
      } while (input >= 0)
    }
    if (changed) {
      // Resolve all changes at the same boundary against one live image.
      while (this.schedule.due(phase.fault, time) >= 0) { /* coalesce */ }
      this.faultToPlc = this.faults.overrides('toPlc', time, { ...this.world.behaviorTagWrites(), ...this.overlay })
      this.faultToPart = this.faults.overrides('toPart', time, { ...this.outputs, ...this.overlay })
    }
    this.toPlc = Object.keys(this.faultToPlc).length ? { ...this.overlay, ...this.faultToPlc } : this.overlay
    this.toPart = Object.keys(this.faultToPart).length ? { ...this.overlay, ...this.faultToPart } : this.overlay
    this.reader = undefined
    this.applied = undefined
  }

  behaviorSignals() {
    const source = this.world.behaviorSignals()
    if (!source || this.toPlc === empty) return source
    if (!this.reader || source !== this.source) {
      this.source = source
      this.reader = withInputs(source, this.toPlc)
    }
    return this.reader
  }

  behaviorTagWrites() {
    const writes = this.world.behaviorTagWrites()
    return this.toPlc === empty ? writes : { ...writes, ...this.toPlc }
  }

  setBehaviorInputTags(outputs: Tags) {
    if (this.outputs !== outputs) this.applied = undefined
    this.outputs = outputs
  }

  drive() {
    const values = this.applied ??= this.toPart === empty ? this.outputs : { ...this.outputs, ...this.toPart }
    this.world.setBehaviorInputTags(values)
  }

  /** Only the next scheduled event can replace these tables. */
  capture() {
    const { overlay, faultToPlc, faultToPart, toPlc, toPart, outputs } = this
    const resume = this.schedule.capture()
    const restore = this.faults.capture()
    return (fresh: ProjectTestBus) => {
      restore(fresh.faults)
      resume(fresh.schedule)
      fresh.overlay = overlay
      fresh.faultToPlc = faultToPlc
      fresh.faultToPart = faultToPart
      fresh.toPlc = toPlc
      fresh.toPart = toPart
      fresh.outputs = outputs
    }
  }

  /** A comparison controller sees the same stimuli and cannot drive the line. */
  observer(): PlcWorldPort {
    const { world } = this
    return {
      get stepCount() { return world.stepCount },
      behaviorSignals: () => this.behaviorSignals(),
      behaviorTagWrites: () => this.behaviorTagWrites(),
      setBehaviorInputTags() {},
    }
  }
}
