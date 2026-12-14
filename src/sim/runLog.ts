import type { SceneJSON } from '../core/types'
import type { RunInput } from './runInputs'
import type { SimWorld } from './world'

export interface RunLog {
  scene: SceneJSON
  hz: number
  inputs: { step: number; input: RunInput }[]
  checks: { step: number; world: number; plc: number | null }[]
  end: number
  finalWorld: number
  cutoff?: 'budget' | 'controller' | 'fault' | 'disabled'
}

/** Owned by the simulation worker. Messages arrive structured-cloned and are treated as immutable.
 * Reserve the start scene separately. Never evict inputs needed to reproduce the prefix. */
export class RunRecorder {
  private readonly inputs: RunLog['inputs'] = []
  private readonly checks: RunLog['checks'] = []
  private stopped?: RunLog
  private bytes = 0
  constructor(private readonly scene: SceneJSON, private readonly hz: number, private readonly limit = 64 * 1024 * 1024) {}

  input(w: SimWorld, input: RunInput): void {
    if (this.stopped) return
    if (input.type === 'runProgram' && input.runs.some(r => r.module)) return this.cut(w, 'controller')
    // Budget for retained objects as well as payload. Keep repeated external writes in order.
    this.bytes += 256 + JSON.stringify(input).length * 2
    if (this.bytes > this.limit) return this.cut(w, 'budget')
    this.inputs.push({ step: w.stepCount, input })
  }

  /** why capture stopped and at which step, once it has */
  get cutoff(): { reason: NonNullable<RunLog['cutoff']>; step: number } | undefined {
    return this.stopped?.cutoff ? { reason: this.stopped.cutoff, step: this.stopped.end } : undefined
  }

  due(step: number): boolean {
    return !this.stopped && step % this.hz === 0
  }

  checkpoint(w: SimWorld, plc: number | null): void {
    if (this.stopped) return
    this.bytes += 96
    if (this.bytes > this.limit) return this.cut(w, 'budget')
    this.checks.push({ step: w.stepCount, world: w.stateHash(), plc })
  }

  cut(w: SimWorld, cutoff: NonNullable<RunLog['cutoff']>): void {
    this.stopped ??= { ...this.read(w), cutoff }
  }

  read(w: SimWorld): RunLog {
    return this.stopped ?? {
      scene: this.scene, hz: this.hz, inputs: this.inputs, checks: this.checks,
      end: w.stepCount, finalWorld: w.stateHash(),
    }
  }
}

/**
 * The log far enough to replay a saved clip that ends at `step`: up to the first checkpoint at or after it, whose world
 * hash becomes the final one, so the replay covers the whole clip and is still checked at its end. That is at most a
 * simulated second past the clip. The whole log when no checkpoint comes after `step`.
 */
export function clipRunLog(log: RunLog, step: number): RunLog {
  const last = log.checks.find((c) => c.step >= step)
  if (step >= log.end || !last) return log
  const checks = log.checks.filter((c) => c.step <= last.step)
  // A checkpoint's hash is taken right after its step, before the inputs that arrive then, so those are left out.
  // The clip ends where it was cut, not where capture stopped, so the log's cutoff does not apply.
  return { scene: log.scene, hz: log.hz, inputs: log.inputs.filter((i) => i.step < last.step), checks, end: last.step, finalWorld: last.world }
}

/** Do not send program source, scene packages or an unbounded image of an external PLC to an agent. */
export function inputPage(log: RunLog, offset: number) {
  const rows = []
  let size = 0
  for (let i = offset; i < log.inputs.length && rows.length < 100; i++) {
    const { step, input } = log.inputs[i]!
    const details = input.type === 'runProgram' ? { controllers: input.runs.map(r => r.controller) }
      : input.type === 'update' ? { parts: input.scene.parts.length }
      : input.type === 'updatePatch' ? { changed: input.changes.map(([, part]) => part.id) }
      : input
    const length = JSON.stringify(details).length
    if (rows.length && size + Math.min(length, 4096) > 32000) break
    rows.push({ index: i, step, time: step / log.hz, type: input.type,
      ...(length <= 4096 ? { details } : { detailsOmitted: true }) })
    size += Math.min(length, 4096)
  }
  const next = offset + rows.length
  return { hz: log.hz, endStep: log.end, endTime: log.end / log.hz, cutoff: log.cutoff,
    total: log.inputs.length, inputs: rows, ...(next < log.inputs.length ? { nextOffset: next } : {}) }
}
