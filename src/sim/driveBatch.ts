import { growColumn } from '../core/parts/componentColumn'
import { DriveIR } from '../core/parts/driveIR'
import type { SignalImage } from '../core/signalImage'
import { SignalSubscriptions } from '../core/signalModule'
import type { PartSchedule } from './partSchedule'
import type { DriveSpec } from './driveCompiler'
import { DriveOutputs } from './driveOutput'
import { RampColumns, type BindColumn } from './factoryKernel'
import type { BehaviorRecord } from './worldTypes'

const UNBOUND = -2 // -1 means a configured input with no value in the image
const CLOSED = -1

/** The input image is stable through a parts phase. Only private ramp state
 * changes here. The attachment loop publishes in its original order. */
export class DriveBatch extends RampColumns {
  readonly ir = new DriveIR()
  readonly outputs = new DriveOutputs()
  readonly values: (Record<string, number | boolean> | undefined)[] = []
  private length = 0
  private image?: SignalImage
  private readonly readers = new SignalSubscriptions()
  private specs: DriveSpec[] = []
  private owners: readonly BehaviorRecord[] = []
  private groupsAtCheckpoint?: Uint32Array
  private schedule?: PartSchedule

  bindDispatch(schedule: PartSchedule, edits?: ReadonlyMap<number, DriveSpec>): void {
    const count = edits?.size ?? this.specs.length
    if (!count) return
    const data = schedule.driveWords(count * 4)
    const ir = this.ir
    let at = 0
    const write = (index: number) => {
      const ramp = ir.ramp[index]!
      data[at++] = ir.attachment[index]!
      data[at++] = ramp
      data[at++] = this.active[ramp]!
      data[at++] = Number(ir.speed[ramp] !== 0) | (this.specs[index]!.travel ? 2 : 0)
    }
    if (edits) for (const index of edits.keys()) write(index)
    else for (let i = 0; i < count; i++) write(i)
    schedule.updateDrives(true, at)
  }

  get drives(): readonly DriveSpec[] { return this.specs }

  reconcile(specs: DriveSpec[], order: number[], owners: readonly BehaviorRecord[] = []): void {
    const ir = this.ir
    this.owners = owners
    if (this.specs.length === specs.length && specs.every((spec, i) => spec === this.specs[i])) {
      ir.attachment.set(order)
      return
    }
    this.specs = specs
    ir.reconcile(specs, order, this.groupsAtCheckpoint)
    this.groupsAtCheckpoint = undefined
    this.syncRows()
  }

  patch(changes: ReadonlyMap<number, DriveSpec>): void {
    this.ir.patch(this.specs, changes)
    for (const [i, spec] of changes) this.specs[i] = spec
    this.syncRows()
  }

  private syncRows(): void {
    const ir = this.ir
    let prune = false
    for (const row of ir.removed) {
      this.readers.forget(row)
      if (this.active[row]) prune = true
      this.active[row] = 0
      this.values[row] = undefined
    }
    if (prune) {
      let keep = 0
      for (let j = 0; j < this.length; j++) {
        const row = this.queue[j]!
        if (this.active[row]) this.queue[keep++] = row
      }
      this.length = keep
    }
    const n = ir.speed.length
    if (this.active.length < n) {
      this.active = growColumn(this.active, n)
      this.queue = growColumn(this.queue, n)
      this.setpoints = growColumn(this.setpoints, n)
      this.gates = growColumn(this.gates, n)
    }
  }

  private subscribe(image: SignalImage, key: string, row: number): number {
    const slot = image.slot(key)
    this.readers.watch(slot, row)
    return slot
  }

  private wake(row: number): void {
    if (this.active[row]) return
    this.active[row] = 1
    this.queue[this.length++] = row
  }

  bind(schedule: PartSchedule | undefined, image: SignalImage, driven: Readonly<Record<string, unknown>>): void {
    this.schedule = schedule
    if (this.image !== image) {
      this.image = image
      this.readers.clear()
      for (let i = 0; i < this.ir.first.length; i++) {
        if (this.ir.first[i] !== -1) this.bindRow(image, driven, i)
      }
    } else for (const i of this.ir.added) this.bindRow(image, driven, i)
    this.ir.added.length = 0
  }

  private bindRow(image: SignalImage, driven: Readonly<Record<string, unknown>>, i: number): void {
    const index = this.ir.first[i]!
    const spec = this.specs[index]!
    this.setpoints[i] = spec.setpoint ? this.subscribe(image, spec.setpoint, i) : UNBOUND
    if (spec.runFrom) {
      // The kernel treats an open, unbound gate as a manual start. A local
      // command always accelerates from zero or the last retained speed.
      if (Number.isNaN(this.ir.speed[i])) this.ir.speed[i] = 0
      const owner = this.owners[this.ir.attachment[index]!]!
      this.gates[i] = owner.tags?.[spec.runFrom] ? UNBOUND : CLOSED
    } else this.gates[i] = spec.run && driven[spec.run] !== undefined ? this.subscribe(image, spec.run, i) : UNBOUND
    this.wake(i)
  }

  localCommand(spec: DriveSpec, run: boolean): void {
    const row = this.ir.rowOf(spec)
    this.gates[row] = run ? UNBOUND : CLOSED
    this.wake(row)
  }

  signalChanged(slot: number): void {
    const readers = this.readers.matching(slot)
    if (readers) for (const row of readers) this.wake(row)
  }

  capture() {
    // An edit can split a shared ramp. Even if wiring converges again, the
    // two belts may be at different speeds. Keep the groups on first bind.
    const groups = this.ir.ramp.slice()
    const speed = this.ir.speed.slice()
    const queue = this.queue.slice(0, this.length).map(row => this.ir.first[row]!)
    return (fresh: DriveBatch, bind: () => void) => {
      if (groups.length) fresh.groupsAtCheckpoint = groups
      bind()
      const ir = fresh.ir
      if (ir.ramp.length !== groups.length) throw Error('Drive checkpoint layout mismatch')
      for (let i = 0; i < groups.length; i++) ir.speed[ir.ramp[i]!] = speed[groups[i]!]!
      fresh.outputs.sample(fresh.ir, fresh.drives, fresh.ir.first.length)
      fresh.active.fill(0)
      fresh.length = 0
      for (const i of queue) fresh.wake(ir.ramp[i]!)
    }
  }

  get pending(): number { return this.length }

  bindColumns(bind: BindColumn): void {
    this.bindRamps(bind, this.ir)
  }

  finish(keep: number): void {
    const ir = this.ir
    this.outputs.sample(ir, this.specs, this.length, this.sampled)
    const data = this.schedule?.driveWords(2 * this.length)
    for (let j = 0; j < this.length; j++) {
      const i = this.sampled[j]!
      if (data) {
        data[j * 2] = i
        data[j * 2 + 1] = (this.active[i]! << 1) | this.outputs.moving(i)
      }
      const spec = this.specs[ir.first[i]!]!
      this.values[i] = this.outputs.readout(i, spec, this.values[i] ?? {})
    }
    this.schedule?.updateDrives(false, 2 * this.length)
    this.length = keep
  }
}
