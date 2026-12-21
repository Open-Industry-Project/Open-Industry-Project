import type { CheckpointIssue, CheckpointDecline } from './checkpointIssue'
import { FixedRun } from './fixedRun'
import type { ProjectFactory, ProjectWorld } from './projectPhysics'
import { replayInto } from './replayRun'
import { RunRecorder, type RunLog } from './runLog'

export interface ProjectCheckpoint {
  step: number
  method: 'copy' | 'replay'
  fallback?: CheckpointIssue
  restore(): FixedRun<ProjectWorld>
  dispose?(): void
}

type Run = FixedRun<ProjectWorld> & {
  nativeCheckpoint?(decline?: CheckpointDecline): Pick<ProjectCheckpoint, 'restore' | 'dispose'> | null
}

/** A replay cursor already owns the log. Avoid copying it for each
 * unmatched snapshot when a script has private state. */
export function copyProjectRun(engine: Run, decline?: CheckpointDecline): ProjectCheckpoint | null {
  if (engine.physics === 'rust') {
    if (!engine.nativeCheckpoint) { decline?.({ reason: 'solver' }); return null }
    const point = engine.nativeCheckpoint(decline)
    return point ? { step: engine.world.stepCount, method: 'copy', ...point } : null
  }
  if (!engine.world.captureLocal) { decline?.({ reason: 'solver' }); return null }
  const controller = engine.captureController(false, decline)
  if (!controller) return null
  const copy = engine.world.captureLocal()
  if (!copy) { decline?.({ reason: 'layout' }); return null }
  return checkpoint(engine, 'copy', log => new FixedRun(copy(), {
    physics: log.physics, controller: controller.restore(), recorder: RunRecorder.fromPrefix(log),
  }))
}

/** Release a local contact snapshot with dispose when replacing it. */
export function saveProjectRun(engine: Run, create: ProjectFactory): ProjectCheckpoint {
  let fallback: CheckpointIssue | undefined
  const copy = copyProjectRun(engine, issue => { fallback = issue })
  if (copy) return copy
  const point = checkpoint(engine, 'replay', log => create(log.scene, { hz: log.hz, recordInputs: true }))
  point.fallback = fallback
  return point
}

function checkpoint(engine: Run, method: ProjectCheckpoint['method'], start: (log: RunLog) => Run): ProjectCheckpoint {
  const log = engine.readRun()
  if (!log || log.cutoff) throw Error('A save point needs an uninterrupted input recording')
  const plc = engine.controller?.stateHash() ?? null
  return {
    step: log.end, method,
    restore() {
      const run = start(log)
      try {
        if (method === 'replay') {
          const result = replayInto(run, log)
          if (result.mismatch) throw Error('Diverged at step ' + result.step + ' in ' + result.mismatch)
        }
        if (run.world.stepCount !== log.end || run.world.stateHash() !== log.finalWorld)
          throw Error('Restored world differs from the save point')
        if ((run.controller?.stateHash() ?? null) !== plc)
          throw Error('Restored controller differs from the save point')
        return run
      } catch (error) {
        run.dispose()
        throw error
      }
    },
  }
}
