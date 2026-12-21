import { clearPackages } from '../core/parts/partRegistry'
import type { CheckpointIssue } from './checkpointIssue'
import type { FixedRun } from './fixedRun'
import { copyProjectRun } from './projectCheckpoint'
import type { ProjectFactory, ProjectWorld } from './projectPhysics'
import { replayInto, type ReplayPosition } from './replayRun'
import type { RunLog } from './runLog'
import { stateAt, type ReplaySample } from './stateAt'

type Engine = FixedRun<ProjectWorld>
interface Snapshot {
  position: ReplayPosition
  restore(): Engine
  dispose?(): void
}

/** Private to one replay worker and one immutable log. Save only matched
 * checkpoints, before the commands logged at that step are applied. */
export class ReplayCursor {
  private copies: Snapshot[] = []
  private fallback?: CheckpointIssue
  private paused?: { engine: Engine; position: ReplayPosition }
  private verified?: { step: number; world: number; plc: number | null }

  constructor(readonly log: RunLog, private readonly create: ProjectFactory) {}

  private remember(engine: Engine, position: ReplayPosition) {
    this.fallback = undefined
    if (this.copies.some(c => c.position.step === position.step)) return
    const copy = copyProjectRun(engine, issue => { this.fallback = issue })
    if (!copy) return
    this.copies.push({ position, restore: copy.restore, dispose: copy.dispose })
    // Bound the number of retained worlds and PLC arenas independently of run duration.
    if (this.copies.length > 3) this.copies.shift()!.dispose?.()
  }

  private start(step: number): { engine: Engine; position?: ReplayPosition } {
    let nearest: Snapshot | undefined
    for (const copy of this.copies) {
      if (copy.position.step <= step && (!nearest || copy.position.step > nearest.position.step)) nearest = copy
    }
    const paused = this.paused
    this.paused = undefined
    if (paused && paused.position.step <= step && (!nearest || paused.position.step >= nearest.position.step)) return paused
    paused?.engine.dispose()
    this.fallback = undefined
    clearPackages()
    if (nearest) return { engine: nearest.restore(), position: nearest.position }
    return { engine: this.create(this.log.scene, { hz: this.log.hz, recordInputs: true }) }
  }

  seek(time: number, variables: string[] = []): ReplaySample {
    this.verified = undefined
    const cached = !!this.paused || !!this.copies.length
    let retried = false
    let sample: ReplaySample
    try {
      sample = this.read(time, variables)
      if (cached && sample.divergedBy !== undefined) {
        this.dispose()
        retried = true
        sample = this.read(time, variables)
      }
    } catch (error) {
      // A layout or a controller can decline restoration. Confirm against a fresh world.
      this.dispose()
      if (!cached) throw error
      retried = true
      sample = this.read(time, variables)
    }
    if (sample.worldHash !== undefined && sample.plcHash !== undefined)
      this.verified = { step: sample.states[0]!.step, world: sample.worldHash, plc: sample.plcHash }
    if (retried) sample.fallback = { reason: 'verification' }
    else if (this.fallback) sample.fallback = this.fallback
    return sample
  }

  private read(time: number, variables: string[]) {
    return stateAt(null, this.log, { times: [time], include: { plc: true }, variables }, (report, visit) => {
      const step = visit.steps[0]!
      const { engine, position } = this.start(step)
      let last = position
      visit.checkpoint = checkpoint => {
        last = checkpoint
        if (step - checkpoint.step <= this.log.hz * 2) this.remember(engine, checkpoint)
      }
      try {
        const result = replayInto(engine, this.log, report, true, visit, position)
        // Script closures cannot be copied. Keep the verified engine for the next forward seek.
        if (result.stopped && last?.step === result.step) this.paused = { engine, position: last }
        return result
      } finally {
        if (this.paused?.engine !== engine) engine.dispose()
      }
    })
  }

  /** The caller owns the returned run. Its recorder ends immediately before the first new input. */
  branch(step: number): Engine {
    const target = this.verified
    if (!target || step !== target.step) throw Error('Branch requires the currently verified replay step')
    const prefix: RunLog = {
      ...this.log, end: step, cutoff: undefined, cutoffMessage: undefined, finalWorld: target.world,
      inputs: this.log.inputs.filter(row => row.step < step),
      checks: this.log.checks.filter(check => check.step <= step),
    }
    const { engine, position } = this.start(step)
    try {
      const result = replayInto(engine, prefix, undefined, false, undefined, position)
      if (result.mismatch || (engine.controller?.stateHash() ?? null) !== target.plc || engine.cutoff)
        throw Error('Branch differs from the verified replay step')
      return engine
    } catch (error) {
      engine.dispose()
      throw error
    }
  }

  dispose() {
    this.paused?.engine.dispose()
    this.paused = this.verified = undefined
    for (const copy of this.copies) copy.dispose?.()
    this.copies = []
  }
}
