import { componentSnapshot } from '../core/replayState'
import { driveMigration, KEEP_ENCODER, KEEP_SPEED } from './componentMigration'
import type { ConveyorFacets, LinearDrive } from './conveyorFacets'
import type { SignalImage } from '../core/signalImage'
import { FactoryKernel } from './factoryKernel'
import { DriveBatch } from './driveBatch'
import type { BehaviorBus } from './behaviorBus'
import type { PartSchedule } from './partSchedule'
import { DeckBatch, driveCompiled } from './deckDrive'
import type { DriveSpec } from './driveCompiler'
import { ComponentPlan, type ComponentProgram } from './componentPlan'
import { builtinKind, captureBuiltin, deviceSpec, driveSpec, partTags, passivePart } from './embeddedBehavior'
import { SleepState } from './partSleep'
import type { CheckpointDecline } from './checkpointIssue'
import type { BehaviorRecord } from './worldTypes'

const EMPTY: Record<string, never> = Object.freeze({})

/** The attachment index is the instruction order. Positive entries select drives,
 * negative entries select devices. Zero calls the individual controller or SDK script. */
export class SimulationPlan {
  private readonly batch = new DriveBatch()
  private readonly mixed = new Map<BehaviorRecord, number>()
  private readonly decks = new DeckBatch(this.batch)
  readonly devices = new ComponentPlan(this.batch, this.decks)
  private dirty = true
  private readonly pendingPassive: number[] = []
  private rows = new Int32Array(0)
  private readonly attachments = new Map<BehaviorRecord, number>()
  private readonly devicesChanged = new Map<BehaviorRecord, ComponentProgram>()
  private readonly drivesChanged = new Map<number, DriveSpec>()
  private linear: (LinearDrive | undefined)[] = []

  private readonly kernel = new FactoryKernel()

  bindKernel(image: SignalImage): void {
    this.kernel.bind(image, this.devices.schedule, this.batch)
  }

  advance(bus: BehaviorBus, dt: number): void {
    this.devices.wakeFeedback(bus.schedule)
    this.devices.schedule.prepare(bus, dt)
    this.kernel.advance(this.devices.schedule, this.batch, dt)
  }

  prepare(work: Int32Array, end: number, dt: number): void {
    if (this.devices.count) this.devices.prepare(work, end, dt)
    if (this.batch.drives.length) this.decks.prepare(work, end)
  }

  dispose(): void { this.kernel.dispose() }

  get driveCount(): number { return this.batch.drives.length - this.mixed.size }

  /** Restore the previous command before binding ramps. A contact step
   * may still have to run with this exact surface velocity. */
  restoreDrive(b: BehaviorRecord, speed: number): void {
    const op = driveSpec(b.handle) ?? deviceSpec(b.handle)?.ops.find(op => op.kind === 'surfaceDrive')
    if (!op) throw Error('Expected a conveyor on ' + b.partId)
    this.batch.ir.startDrive(op, speed * op.sign)
    driveCompiled(b, op, speed)
  }

  captureParts(parts: readonly BehaviorRecord[], decline?: CheckpointDecline) {
    if (this.dirty || this.drivesChanged.size || this.devicesChanged.size || this.rows.length !== parts.length) {
      decline?.({ reason: 'plan' })
      return null
    }
    const controllers = new Map<number, NonNullable<ReturnType<typeof captureBuiltin>>>()
    for (const [i, { handle, partId }] of parts.entries()) {
      // Replay rebuilds the load cell's previous vertical velocity and sleeping
      // support shares. A contact snapshot alone loses the next force sample.
      if (this.rows[i]! < 0 && deviceSpec(handle)?.ops.some(op => op.kind === 'loadCell')) {
        decline?.({ reason: 'device', partId })
        return null
      }
      if (this.rows[i] || passivePart(handle)) continue
      const restore = captureBuiltin(handle)
      if (!restore) {
        const device = builtinKind(handle) || deviceSpec(handle) || driveSpec(handle)
        decline?.({ reason: device ? 'device' : 'script', partId })
        return null
      }
      controllers.set(i, restore)
    }
    const rows = this.rows.slice()
    const drives = this.batch.capture()
    const devices = this.devices.capture()
    return (bus: BehaviorBus, bind: () => void) => {
      const fresh = bus.plan
      drives(fresh.batch, bind)
      if (fresh.rows.length !== rows.length || rows.some((row, i) => row !== fresh.rows[i]))
        throw Error('Checkpoint instruction order mismatch')
      devices(fresh.devices)
      for (const [i, restore] of controllers) {
        const b = bus.behaviors[i]!
        restore(b.handle, clock => {
          b.sleep ??= new SleepState(partTags(b.handle), bus.schedule.reactions)
          bus.schedule.trackClock(b, clock)
        })
      }
      for (const [at, instruction] of rows.entries()) {
        if (instruction <= 0) continue
        const index = instruction - 1
        const ramp = fresh.batch.ir.ramp[index]!
        fresh.batch.values[ramp] = bus.behaviors[at]!.values
      }
      fresh.batch.bindDispatch(bus.schedule)
      bus.schedule.finishDrives()
    }
  }

  /** Capture before teardown releases the behavior handle and travel slot.
   * Only a rebuild of this placement can claim the state, never a later add. */
  prepareReload(bus: BehaviorBus, before: BehaviorRecord) {
    const device = deviceSpec(before.handle)
    const drive = driveSpec(before.handle)
    if (!device?.ops.length && !drive) return
    const surface = drive ?? device?.ops.find(op => op.kind === 'surfaceDrive')
    const travel = before.counter && bus.counters.snapshot(before.counter)
    return (after: BehaviorRecord) => {
      const next = deviceSpec(after.handle)
      const spec = driveSpec(after.handle)
      if (device?.ops.length && next?.ops.length) this.devices.replace(before, after)
      const target = spec ?? next?.ops.find(op => op.kind === 'surfaceDrive')
      if (!surface || !target) return
      const keep = driveMigration(surface, target)
      if (!(keep & KEEP_SPEED)) return
      const speed = this.batch.ir.driveSpeed(surface)
      if (speed !== undefined) this.batch.ir.startDrive(target, speed)
      if (travel && (keep & KEEP_ENCODER)) after.counter = bus.counters.restoreDistance(travel)
    }
  }

  invalidate(): void {
    this.dirty = true
    this.devicesChanged.clear()
    this.drivesChanged.clear()
  }

  /** The rig and its deck slots survived this edit. Coalesce rewrites until
   * the step boundary. A change of instruction family needs a new order. */
  edit(b: BehaviorRecord, schedule: PartSchedule): void {
    if (this.dirty) return
    const at = this.attachments.get(b)
    if (at === undefined) return this.invalidate()
    const instruction = this.rows[at]!
    if (instruction < 0) {
      const device = deviceSpec(b.handle)
      if (!device) return this.invalidate()
      const slot = this.mixed.get(b)
      const drive = device.ops.find(op => op.kind === 'surfaceDrive')
      if (slot !== undefined && drive) this.drivesChanged.set(slot, drive)
      else if (slot !== undefined || drive) return this.invalidate()
      this.devicesChanged.set(b, device)
    } else if (instruction > 0) {
      const drive = driveSpec(b.handle)
      if (!drive) return this.invalidate()
      this.drivesChanged.set(instruction - 1, drive)
    } else return this.invalidate()
    schedule.select(at, true)
  }

  compile(bus: BehaviorBus, forceScripts: boolean, hasSensors: (id: string) => boolean, facets: Pick<ConveyorFacets, 'bindLinear'>): void {
    if (!this.dirty) {
      // The first tick publishes empty commands and tags in attachment order.
      // A checkpoint restores those same tables before binding the schedule.
      if (this.pendingPassive.length) {
        for (const at of this.pendingPassive) {
          if (bus.behaviors[at]!.tags) bus.schedule.select(at, false)
        }
        this.pendingPassive.length = 0
      }
      if (this.devicesChanged.size) {
        this.devices.reconcile(this.devicesChanged, b => -1 - this.rows[this.attachments.get(b)!]!)
        this.devices.bindWorld(bus.schedule.world, this.devicesChanged, hasSensors, b => this.attachments.get(b)!)
        this.devicesChanged.clear()
      }
      if (this.drivesChanged.size) {
        this.batch.patch(this.drivesChanged)
        this.batch.bindDispatch(bus.schedule, this.drivesChanged)
        this.drivesChanged.clear()
      }
      return
    }
    this.dirty = false
    bus.schedule.rebuild()
    const parts = bus.behaviors
    this.rows = new Int32Array(parts.length)
    const devices = new Map<BehaviorRecord, ComponentProgram>()
    const specs: DriveSpec[] = []
    const order: number[] = []
    this.linear = []
    this.pendingPassive.length = 0
    this.attachments.clear()
    this.mixed.clear()
    if (bus.inputs && !forceScripts) for (let at = 0; at < parts.length; at++) {
      const b = parts[at]!
      if (b.partId && b.rigIndex === undefined && !b.mobile && !b.copyDecks && !b.entry &&
          !b.conveyorEntries && passivePart(b.handle) && !hasSensors(b.partId)) {
        this.pendingPassive.push(at)
        continue
      }
      const device = deviceSpec(b.handle)
      if (device && b.partId && !b.copyDecks) {
        this.attachments.set(b, at)
        devices.set(b, device)
        this.rows[at] = -devices.size
        const drive = device.ops.find(op => op.kind === 'surfaceDrive')
        if (drive) {
          // Advance the ramp with all other belts. Its outputs still belong
          // to the device and must appear in component declaration order.
          this.mixed.set(b, specs.length)
          specs.push(drive)
          this.linear.push(undefined)
          order.push(at)
        }
        continue
      }
      const spec = driveSpec(b.handle)
      if (!spec || !b.partId || !(b.conveyorEntries || b.entry) || b.copyDecks || hasSensors(b.partId)) continue
      this.attachments.set(b, at)
      this.rows[at] = specs.push(spec)
      this.linear.push(spec.surface === 'arc' ? undefined : facets.bindLinear(b))
      order.push(at)
    }
    this.devices.reconcile(devices)
    this.devices.bindWorld(bus.schedule.world, devices, hasSensors, b => this.attachments.get(b)!)
    this.batch.reconcile(specs, order, parts)
    this.decks.bind(parts, this.linear, this.rows, this.mixed.size ? this.devices.count : 0)
    bus.schedule.bind(this.rows)
    this.batch.bindDispatch(bus.schedule)
  }

  snapshot(bus: BehaviorBus): string {
    const ir = this.batch.ir
    return componentSnapshot(bus.behaviors.map((b, at) => {
      const drive = this.rows[at]! - 1
      const row = drive >= 0 && !this.dirty ? ir.ramp[drive] : undefined
      return {
        id: b.partId, device: this.devices.snapshot(b),
        drive: row === undefined ? undefined : { speed: ir.speed[row], active: this.batch.active[row] },
        travel: b.counter ? bus.counters.snapshot(b.counter) : undefined,
      }
    }))
  }

  get drives() { return this.batch.drives.length ? this.batch : undefined }

  instruction(at: number): number { return this.rows[at]! }

  /** Publish in script order. The same sample drives contacts, interlocks,
   * frame values, PLC feedback and the recording's ordered tag changes. */
  publish(bus: BehaviorBus, b: BehaviorRecord, i: number, dt: number, facets: Pick<ConveyorFacets, 'syncPart'>, started: BehaviorRecord[]): void {
    const batch = this.batch
    const spec = batch.drives[i]!
    const row = batch.ir.ramp[i]!
    const v = batch.outputs.speed(row)
    const linear = this.linear[i]
    const speed = this.decks.publish(b, i, linear, started)
    if (!linear) facets.syncPart(b)
    bus.setConveyorSpeed(b.partId!, speed)
    b.joints = b.grips = b.lamps = b.displays = b.subPoses = EMPTY
    b.gripsOn = false
    const tags: Record<string, number | boolean> = spec.running || spec.velocity || spec.travel ? {} : EMPTY
    if (b.values !== batch.values[row]) {
      b.values = batch.values[row]!
      bus.schedule.commands.drive(b)
    }
    batch.outputs.tags(row, spec, tags)
    if (spec.travel) {
      spec.travel.speed = v
      const counter = b.counter ??= bus.counters.allocate()
      bus.counters.command(counter, spec.travel, dt, tags)
    }
    bus.setPartTags(b, tags)
  }
}
