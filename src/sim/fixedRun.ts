import type { CheckpointDecline } from './checkpointIssue'
import { faultText } from './faultText'
import { PlcGroup } from './plcGroup'
import type { PlcWorldPort } from './plcHost'
import type { PlcThread } from './plcThread'
import { applyDeviceInput, needsScan, type Direct, type RunInput } from './runInputs'
import type { FlowFact } from '../core/flow/flowFacts'
import type { ScanDelta } from '../core/live/scanHistory'
import type { ProjectPhysics } from './projectPhysics'
import { StepHost, type WorldPhases } from './runHost'
import type { RunRecorder, RunLog } from './runLog'

type Controller = PlcGroup | PlcThread

export interface ClockOptions {
  onPlcFault?: (error: unknown) => void
  onScan?: (elapsedMs: number) => void
}

export interface RunWorld extends PlcWorldPort {
  readonly hz: number
  readonly phases?: WorldPhases
  step(afterParts?: () => void): void | boolean | Promise<void>
  stateHash(): number
  flowFactsOf(opts?: { finish?: boolean }): { facts: readonly FlowFact[]; overflow: number }
  setBehaviorDrivenTags(tags: string[]): void
  usePart(partId: string, link?: string): void
  applyInput?(controller: Controller | null, message: Direct): void
  dispose(): void
}

/** Controller and recording adapters for the shared Rust step sequence. */
export class FixedRun<W extends RunWorld> {
  readonly dt: number
  readonly physics?: ProjectPhysics
  private plc: Controller | null
  private readonly clock: ClockOptions
  protected recorder?: RunRecorder
  private disposed = false
  private watch?: { names: string[]; send(batch: ScanDelta): void; active: boolean }
  readonly host: StepHost

  constructor(readonly world: W, options: ClockOptions & {
    physics?: ProjectPhysics
    controller?: Controller | null
    recorder?: RunRecorder
  }) {
    this.dt = 1 / world.hz
    this.physics = options.physics
    this.clock = { onScan: options.onScan, onPlcFault: options.onPlcFault }
    this.plc = options.controller ?? null
    this.recorder = options.recorder
    // The scan digest belongs to the start of the step. A threaded scan can
    // change it as soon as parts have finished producing their outputs.
    let due = false
    let digest: number | null = null
    this.host = new StepHost(world.phases, {
      scan: (next, check) => {
        this.scan()
        due = !!this.recorder?.due(next)
        digest = due || check ? this.controllerDigest(!!check) : null
        return !check || check(digest)
      },
      step: afterParts => world.step(afterParts),
      afterParts: () => {
        if (!this.plc || !('afterParts' in this.plc)) return
        try {
          this.plc.afterParts(world, this.dt)
        } catch (error) {
          this.fault(error)
        }
      },
      checkpoint: () => {
        if (due && !this.disposed) this.recorder?.checkpoint(world, digest)
      },
    })
  }

  get controller(): Controller | null { return this.plc }
  get cutoff() { return this.recorder?.cutoff }

  /** A recording can span several controller attachments. It never becomes a run input. */
  recordScans(names: string[], send: (batch: ScanDelta) => void) {
    this.drainScans(true)
    this.watch = names.length ? { names: [...names], send, active: false } : undefined
    this.beginScans()
  }

  private beginScans(time = this.world.stepCount / this.world.hz) {
    if (!this.watch || !this.plc) return
    this.watch.active = this.plc.startTrace(this.watch.names, time, true)
    if (!this.watch.active) this.watch.send({ from: time, to: time, changes: [], unavailable: true })
  }

  drainScans(stop = false) {
    if (!this.watch?.active || !this.plc) return
    const batch = this.plc.drainScans(stop)
    const t = this.world.stepCount / this.world.hz
    this.watch.send(batch ?? { from: t, to: t, changes: [], unavailable: true })
    if (stop || !batch || batch.changesOmitted) this.watch.active = false
    // An incomplete update is a gap. Resume with the actual PLC values.
    if (!stop && batch?.changesOmitted) this.beginScans(batch.to)
  }

  protected assertOpen(): void {
    if (this.disposed) throw new Error('Simulation has been disposed')
  }

  /** Transfer ownership to the worker when it parks a controller for restart. */
  releaseController(): Controller | null {
    this.drainScans(true)
    const old = this.plc
    this.plc = null
    return old
  }

  private detach(): void {
    const old = this.releaseController()
    if (old && 'stop' in old) old.stop()
  }

  /** The live worker may supply an already compiled or threaded controller. */
  attach(message: Extract<RunInput, { type: 'runProgram' }>, next: Controller): void {
    this.assertOpen()
    this.recorder?.input(this.world, message)
    this.detach()
    this.plc = next
    this.beginScans()
  }

  /** Apply only compatible code. Finish any scans due on the old code before
   * moving its state, whether or not they already started on another thread. */
  applyProgram(source: string, warm = false): boolean {
    this.assertOpen()
    const apply = this.plc?.prepareChange(source, warm)
    if (!apply) return false
    this.scan()
    if (!this.plc || !apply()) return false
    this.recorder?.input(this.world, { type: 'applyProgram', source, ...(warm && { warm }) })
    return true
  }

  input(message: RunInput): void {
    this.assertOpen()
    if (message.type === 'runProgram') {
      if (message.runs.some(r => r.module)) throw new Error('External controller modules require a dedicated worker')
      this.attach(message, new PlcGroup(message.runs))
      return
    }
    if (message.type === 'applyProgram') {
      // A run moved here from Rust repeats its edits. Only Rust can carry a program's memory past added variables.
      if (!this.applyProgram(message.source, message.warm)) {
        throw new Error('This change needs the script engine, which cannot repeat a program edit that added variables. Play again to run the edited program.')
      }
      return
    }
    if (message.type === 'stopProgram') {
      this.recorder?.input(this.world, message)
      this.detach()
      return
    }
    if (needsScan(message)) this.scan()
    if (this.recorder) this.recorder.input(this.world, message, () => this.direct(message))
    else this.direct(message)
  }

  private direct(message: Direct): void {
    if (this.world.applyInput) return this.world.applyInput(this.plc, message)
    if (!applyDeviceInput(this.world, this.plc, message)) throw Error('Unsupported world input ' + message.type)
  }

  private fault(error: unknown): void {
    this.endCapture('fault', faultText(error))
    this.detach()
    if (!this.clock.onPlcFault) throw error
    this.clock.onPlcFault(error)
  }

  /** Resolve due scans before a boundary command. A test can interpose faults
   * on either side of the bus. step() reuses the result at this boundary. */
  scan(port: PlcWorldPort = this.world): void {
    this.assertOpen()
    if (!this.plc) return
    const report = this.clock.onScan
    const start = report ? performance.now() : 0
    try {
      this.plc.beforeStep(port, this.dt)
    } catch (error) {
      this.fault(error)
    }
    report?.(performance.now() - start)
  }

  protected controllerDigest(replaying: boolean): number | null {
    if (!this.plc) return null
    try {
      return this.plc.stateHash()
    } catch (error) {
      if (replaying) throw error
      this.endCapture('fault', 'Cannot read the controller state: ' + faultText(error))
      return null
    }
  }

  /** The PLC image belongs to the start of this step. A threaded scan may
   * start changing it as soon as the parts have written their outputs. */
  step(overlap = false, checkPlc?: (hash: number | null) => boolean): boolean {
    const result = this.advance(overlap, checkPlc)
    if (typeof result !== 'boolean') throw new Error('A deferred contact step requires the worker clock')
    return result
  }

  /** Play can suspend one tick to load contacts after the PLC was sampled.
   * Keep that scan's digest until the tick is complete. Headless runs have
   * their modules on entry and never allocate a promise here. */
  advance(overlap: boolean, checkPlc?: (hash: number | null) => boolean): boolean | Promise<void> {
    this.assertOpen()
    return this.host.once(this.world.stepCount, this.dt, overlap, checkPlc)
  }

  /** A local group copies its controllers and any in-flight network traffic together. */
  captureController(fixedLayout = false, decline?: CheckpointDecline) {
    if (!this.recorder) { decline?.({ reason: 'recording' }); return }
    const runs = this.recorder.checkpointPrograms(fixedLayout, decline)
    if (!runs) return
    if (!this.plc && !runs.length) return { runs, restore: () => null }
    const restore = this.plc instanceof PlcGroup && runs.length && this.plc.captureLocal()
    if (!restore) { decline?.({ reason: 'controller' }); return }
    return { runs, restore() {
      const copy = new PlcGroup(structuredClone(runs))
      restore(copy)
      return copy
    } }
  }

  readRun(): RunLog | null {
    this.assertOpen()
    return this.recorder?.read(this.world) ?? null
  }

  endCapture(reason: 'disabled' | 'fault' = 'disabled', message?: string): void {
    this.assertOpen()
    this.recorder?.cut(this.world, reason, message)
  }

  forgetRun(): void { this.recorder = undefined }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    try {
      this.detach()
    } finally {
      this.world.dispose()
    }
  }
}
