import type { SceneJSON } from '../core/types'
import { PlcGroup } from './plcGroup'
import type { PlcThread } from './plcThread'
import { applyInput, needsScan, type RunInput } from './runInputs'
import { RunRecorder, type RunLog } from './runLog'
import { SimWorld, type JoltModule } from './world'

type Controller = PlcGroup | PlcThread
type EngineOptions = NonNullable<ConstructorParameters<typeof SimWorld>[2]> & {
  recordInputs?: boolean
  recordTags?: boolean
  onPlcFault?: (error: unknown) => void
  onScan?: (elapsedMs: number) => void
}

/** One fixed-clock run. The caller owns pacing and the package registry.
 * Scene and input messages are immutable for the lifetime of a recording. */
export class SimulationEngine {
  readonly world: SimWorld
  readonly dt: number
  private plc: Controller | null = null
  private recorder?: RunRecorder
  private disposed = false

  constructor(jolt: JoltModule, private scene: SceneJSON, private readonly options: EngineOptions = {}) {
    this.world = new SimWorld(jolt, scene, options)
    this.dt = 1 / this.world.hz
    if (options.recordInputs) this.recorder = new RunRecorder(scene, this.world.hz)
    if (options.recordTags) this.world.recordTagChanges(true)
  }

  get controller(): Controller | null { return this.plc }
  get cutoff() { return this.recorder?.cutoff }

  private assertOpen(): void {
    if (this.disposed) throw new Error('Simulation has been disposed')
  }

  /** Transfer ownership to the worker when it parks a controller for restart. */
  releaseController(): Controller | null {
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
  }

  input(message: RunInput): void {
    this.assertOpen()
    if (message.type === 'runProgram') {
      if (message.runs.some(r => r.module)) throw new Error('External controller modules require a dedicated worker')
      this.attach(message, new PlcGroup(message.runs))
      return
    }
    if (message.type === 'stopProgram') {
      this.recorder?.input(this.world, message)
      this.detach()
      return
    }
    if (needsScan(message)) this.scan()
    this.recorder?.input(this.world, message)
    this.scene = applyInput(this.world, this.scene, this.plc, message)
  }

  private fault(error: unknown): void {
    this.endCapture('fault')
    this.detach()
    if (!this.options.onPlcFault) throw error
    this.options.onPlcFault(error)
  }

  private scan(): void {
    if (!this.plc) return
    const report = this.options.onScan
    const start = report ? performance.now() : 0
    try {
      this.plc.beforeStep(this.world, this.dt)
    } catch (error) {
      this.fault(error)
    }
    report?.(performance.now() - start)
  }

  private controllerDigest(replaying: boolean): number | null {
    if (!this.plc) return null
    try {
      return this.plc.stateHash()
    } catch (error) {
      if (replaying) throw error
      this.endCapture('fault')
      return null
    }
  }

  /** The PLC image belongs to the start of this step. A threaded scan may
   * start changing it as soon as the parts have written their outputs. */
  step(overlap = false, checkPlc?: (hash: number | null) => boolean): boolean {
    this.assertOpen()
    this.scan()
    const w = this.world
    const due = this.recorder?.due(w.stepCount + 1)
    const digest = due || checkPlc ? this.controllerDigest(!!checkPlc) : null
    if (checkPlc && !checkPlc(digest)) return false

    const thread = overlap && this.plc && 'afterParts' in this.plc ? this.plc : null
    w.step(thread ? () => {
      try {
        thread.afterParts(w, this.dt)
      } catch (error) {
        this.fault(error)
      }
    } : undefined)

    if (due) this.recorder?.checkpoint(w, digest)
    return true
  }

  readRun(): RunLog | null {
    this.assertOpen()
    return this.recorder?.read(this.world) ?? null
  }

  endCapture(reason: 'disabled' | 'fault' = 'disabled'): void {
    this.assertOpen()
    this.recorder?.cut(this.world, reason)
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
