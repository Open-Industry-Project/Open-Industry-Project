import { componentInputs } from '../core/parts/componentDefinition'
import { growColumn } from '../core/parts/componentColumn'
import type { ComponentIR } from '../core/parts/componentIR'
import type { LogicOp } from '../core/parts/componentLogic'
import type { BehaviorOutput } from './embeddedBehavior'
import type { SignalImage } from '../core/signalImage'
import { SignalSubscriptions } from '../core/signalModule'
import { markKeySet } from '../core/watchKeys'
import type { BehaviorBus } from './behaviorBus'
import type { BindColumn } from './factoryKernel'
import type { BehaviorRecord } from './worldTypes'
import type { PartSchedule } from './partSchedule'
import { NativeMotion } from './nativeMotion'
import { DeviceRuntime } from './deviceRuntime'
import { LogicTags, signalNames } from './signalNames'
import type { WorldCommands } from './worldCommands'

/** A bank of actuators often receives the same command. Retained frames keep
 * the previous command, so publish a new record only on a change of stroke. */
export class JointOutput {
  private table?: Record<string, number>
  private constructor(private readonly name: string) {}

  static bind(byName: Map<string, JointOutput>, name: string) {
    let output = byName.get(name)
    if (!output) byName.set(name, output = new JointOutput(name))
    return output
  }

  at(value: number) {
    if (!this.table || !Object.is(this.table[this.name], value)) this.table = Object.freeze({ [this.name]: value })
    return this.table
  }
}

const UNBOUND = -2 // -1 is a named signal missing from the current image
const FEEDBACK = -3

/** Resolve each signal name once per layout. The previous output values also
 * serve as the numeric comparison columns for a sleeping or unchanged row. */
class LogicPorts {
  private readonly slots: Int32Array
  private readonly values: Float64Array
  private published?: BehaviorOutput['tags']

  constructor(private readonly op: LogicOp, subscribe: (tag: string) => number) {
    this.values = new Float64Array(op.outputs.length)
    const own = new Map<string, number>()
    if (op.inputs.some(p => p.previous)) op.outputs.forEach(({ tag }, i) => own.set(tag, i))
    this.slots = Int32Array.from(op.inputs, ({ tag, previous }) =>
      previous ? FEEDBACK - (own.get(tag) ?? op.outputs.length) : subscribe(tag))
  }

  stage(io: Float64Array, signals: Float64Array, owner: BehaviorRecord) {
    const bank = owner.logicTags
    const previous = bank && bank.initial === this.published ? bank.initial : owner.tags
    const local = previous && previous === this.published
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!
      if (slot <= FEEDBACK) {
        const out = FEEDBACK - slot
        io[i] = local && out < this.values.length ? this.values[out]! : Number(previous?.[this.op.inputs[i]!.tag] ?? 0)
      } else if (slot === UNBOUND) io[i] = NaN
      else {
        const value = signals[slot]
        io[i] = Number.isFinite(value) ? value! : 0
      }
    }
  }

  /** Feedback from the same row can compare the staged input directly with
   * its result. A sibling device may publish while this row sleeps. */
  feedbackChanged(io: Float64Array, previous: BehaviorRecord['tags'], tags: BehaviorOutput['tags']): boolean {
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!
      if (slot > FEEDBACK) continue
      const out = FEEDBACK - slot
      if (tags === this.published && out < this.values.length) {
        if (!Object.is(io[i], this.values[out])) return true
      } else {
        const tag = this.op.inputs[i]!.tag
        if (!Object.is(Number(previous?.[tag] ?? 0), Number(tags[tag] ?? 0))) return true
      }
    }
    return false
  }

  publish(io: Float64Array, writes: BehaviorOutput['tags'], owner: BehaviorRecord, single?: BehaviorOutput) {
    const { inputs, outputs } = this.op
    let changed = this.published !== writes
    const live = !changed && owner.logicTags === single?.logicTags ? owner.logicTags : undefined
    for (let i = 0; i < outputs.length; i++) {
      const value = io[inputs.length + i]!
      if (!Object.is(this.values[i], value)) {
        this.values[i] = value
        if (live) live.changed[live.count++] = i
        changed = true
      }
    }
    if (live || !changed) return writes
    const tags: BehaviorOutput['tags'] = {}
    for (let i = 0; i < outputs.length; i++) {
      const { tag, type } = outputs[i]!
      if (tag) tags[tag] = type === 'BOOL' ? this.values[i] !== 0 : this.values[i]!
    }
    markKeySet(tags, outputs)
    // Only a standalone bank has no sibling writes to merge. Blanks,
    // aliases and integer keys can change the writer order in a JS object.
    if (single && outputs.length >= 128) {
      const names = signalNames(tags)!
      single.logicTags = names.length === outputs.length && names.every((name, i) => name === outputs[i]!.tag)
        ? new LogicTags(tags, names, this.values) : undefined
    }
    return this.published = tags
  }
}

/** Rows subscribe once per signal layout. The same row may depend on two
 * signals, a hand toggle and an unfinished stroke in a single tick. */
export class ComponentSchedule {
  constructor(private readonly ir: ComponentIR) {}

  // A fixed component has no script to wake. Undefined marks a removed row.
  private readonly owners: (BehaviorRecord | null | undefined)[] = []
  private readonly readers = new SignalSubscriptions()
  readonly devices = new DeviceRuntime()
  world?: WorldCommands

  private readonly hands = new Set<number>()
  private readonly added: number[] = []
  private image?: SignalImage
  private primary = new Int32Array(0)
  private secondary = new Int32Array(0)
  private readonly logic: (LogicPorts | undefined)[] = []
  dirty: Uint8Array = new Uint8Array(0)
  private count = 0
  private removedMotion = false
  private readonly motion = new NativeMotion()

  get capacity() { return this.ir.stroke.length }
  get rowCapacity() { return this.ir.code.length }
  get pending() { return this.count }

  bindColumns(bind: BindColumn): void {
    this.motion.bind(bind, this.capacity)
    this.dirty = bind(this.dirty, this.rowCapacity)
  }

  get moving() { return this.motion.moving }
  get positions() { return this.motion.positions }
  get on() { return this.motion.on }
  get signals() { return this.image!.slotNumbers }

  /** Bind inputs on the new plan before restoring its unfinished strokes. */
  capture(rows: readonly number[], slots: readonly number[]) {
    const restoreDevices = this.devices.capture(rows, slots)
    const dirty = Uint8Array.from(rows, row => this.dirty[row]!)
    const { positions, on, latch, moving, queue } = this.motion
    const motions = rows.filter(row => 'joint' in this.ir.ops[row]!).map(row => this.ir.motion[row]!)
    const target = new Uint32Array(positions.length)
    motions.forEach((i, index) => { target[i] = index })
    const strokes = {
      positions: Float64Array.from(motions, i => positions[i]!),
      on: Uint8Array.from(motions, i => on[i]!),
      latch: Uint8Array.from(motions, i => latch[i]!),
      moving: Uint8Array.from(motions, i => moving[i]!),
      queue: queue.subarray(0, this.count).map(i => target[i]!),
    }
    return (fresh: ComponentSchedule) => {
      restoreDevices?.(fresh.devices)
      fresh.dirty.set(dirty)
      fresh.motion.positions.set(strokes.positions)
      fresh.motion.on.set(strokes.on)
      fresh.motion.latch.set(strokes.latch)
      fresh.motion.moving.set(strokes.moving)
      fresh.motion.queue.set(strokes.queue)
      fresh.count = strokes.queue.length
    }
  }

  private readonly saved = new WeakMap<object, { position: number; latch: number }>()

  attachFixed(row: number): void {
    this.owners[row] = null
    this.added.push(row)
  }

  attach(row: number, owner: BehaviorRecord): void {
    this.owners[row] = owner
    this.added.push(row)
    const op = this.ir.ops[row]!
    if ('joint' in op && op.hand) this.hands.add(row)
  }

  restoreMotion(op: object, position: number, latch: number): void {
    this.saved.set(op, { position, latch })
  }

  toggle(row: number): void {
    this.motion.latch[this.ir.motion[row]!]! ^= 1
    this.mark(row)
  }

  replaceOwner(row: number, owner: BehaviorRecord): void {
    this.owners[row] = owner
    this.mark(row)
  }

  detach(row: number, successor?: object): void {
    const op = this.ir.ops[row]!
    this.devices.release(row, op)
    if (op.kind === 'logic') this.logic[row] = undefined
    if ('joint' in op) {
      const i = this.ir.motion[row]!
      this.saved.set(successor ?? op, { position: this.positions[i]!, latch: this.motion.latch[i]! })
      if (this.moving[i]) this.removedMotion = true
      this.hands.delete(row)
    }
    this.readers.forget(row)
    this.owners[row] = undefined
  }

  /** Discard removed strokes before the instruction slots can be reused. */
  prune(): void {
    if (!this.removedMotion) return
    this.removedMotion = false
    let keep = 0
    for (let j = 0; j < this.count; j++) {
      const i = this.motion.queue[j]!
      if (this.owners[this.motion.row[i]!] !== undefined) this.motion.queue[keep++] = i
    }
    this.count = keep
  }

  private mark(row: number): void {
    this.world?.enqueue(row, this.primary[row]!)
    this.owners[row]?.sleep?.wake()
    this.dirty[row] = 1
    if (!('joint' in this.ir.ops[row]!)) return
    const i = this.ir.motion[row]!
    if (this.moving[i]) return
    this.moving[i] = 1
    this.motion.queue[this.count++] = i
  }

  private subscribe(name: string, row: number): number {
    if (!name) return UNBOUND
    const slot = this.image!.slot(name)
    this.readers.watch(slot, row)
    return slot
  }

  private bindRow(row: number, driven: Readonly<Record<string, unknown>>): void {
    const op = this.ir.ops[row]!
    const { input, primary, secondary } = componentInputs(op)
    const reads = input === 'always' || (input === 'controlled' && driven[primary] !== undefined)
    this.primary[row] = reads ? this.subscribe(primary, row) : UNBOUND
    this.secondary[row] = this.subscribe(secondary, row)
    if (op.kind === 'logic') {
      this.logic[row] = new LogicPorts(op, tag => driven[tag] === undefined ? UNBOUND : this.subscribe(tag, row))
    }
    if ('joint' in op) this.motion.configure(this.ir, row, this.primary[row]!)
    this.mark(row)
  }

  bind(image: SignalImage, driven: Readonly<Record<string, unknown>>): void {
    if (this.image === image && !this.added.length) return
    const n = this.ir.code.length
    if (this.primary.length < n) {
      this.primary = growColumn(this.primary, n)
      this.secondary = growColumn(this.secondary, n)
    }
    if (this.dirty.length < n) this.dirty = growColumn(this.dirty, n)
    for (const row of this.added) {
      const op = this.ir.ops[row]!
      if ('joint' in op) {
        const i = this.ir.motion[row]!
        const saved = this.saved.get(op)
        this.positions[i] = saved?.position ?? NaN
        this.motion.latch[i] = saved?.latch ?? Number(op.initial)
        this.moving[i] = 0
      }
    }
    if (image !== this.image) {
      this.image = image
      this.readers.clear()
      for (let row = 0; row < this.owners.length; row++) if (this.owners[row] !== undefined) this.bindRow(row, driven)
    } else for (const row of this.added) this.bindRow(row, driven)
    this.added.length = 0
  }

  signalChanged(schedule: PartSchedule | undefined, slot: number): void {
    const rows = this.readers.matching(slot)
    if (rows) for (const row of rows) {
      this.mark(row)
      schedule?.wake(this.owners[row]!)
    }
  }

  bound(row: number): boolean { return this.primary[row] !== UNBOUND }
  slot(row: number): number { return this.primary[row]! }
  numeric(row: number): number { return this.image!.numeric(this.primary[row]!) }
  bit(row: number): boolean { return this.numeric(row) !== 0 }
  local(row: number, tag: string): number { return Number(this.owners[row]!.tags?.[tag] ?? 0) }
  auxiliary(row: number): number { return this.image!.numeric(this.secondary[row]!) }

  stageLogic(row: number, op: LogicOp) {
    this.logic[row]!.stage(this.devices.logicIO(row, op), this.signals, this.owners[row]!)
  }

  publishLogic(row: number, op: LogicOp, writes: BehaviorOutput['tags'], single?: BehaviorOutput) {
    return this.logic[row]!.publish(this.devices.logicIO(row, op), writes, this.owners[row]!, single)
  }

  feedbackChanged(row: number, previous: BehaviorRecord['tags'], tags: BehaviorOutput['tags']) {
    const op = this.ir.ops[row]!
    return op.kind === 'logic' && this.logic[row]!.feedbackChanged(this.devices.logicIO(row, op), previous, tags)
  }

  snapshot(i: number) {
    return { position: this.positions[i], latch: this.motion.latch[i], command: this.on[i], moving: this.moving[i] }
  }

  /** Only private motion state changes here. The attachment loop still publishes
   * each joint, surface command and signal after earlier scripts have run. */
  prepare(bus: BehaviorBus, dt: number): void {
    const due = this.devices.advance(dt)
    if (due) for (const row of due) {
      this.mark(row)
      bus.schedule.wake(this.owners[row]!)
    }
    if (bus.anyUse) for (const row of this.hands) {
      if (!bus.wasUsed(this.owners[row]!.partId!)) continue
      this.toggle(row)
    }
  }

  finish(keep: number): void {
    this.count = keep
    const edges = this.motion.edges
    for (let j = 1; j <= edges[0]!; j++) {
      const targets = this.ir.dependents[edges[j]!]
      if (targets) for (const row of targets) this.dirty[row] = 1
    }
  }
}
