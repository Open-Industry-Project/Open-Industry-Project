import { clearPackages } from '../core/parts/partRegistry'
import { replayInto, type ReplayReport, type ReplayVisit as WorldVisit } from './replayRun'
import { factoryPlan } from './factoryPhysics'
import { SimulationEngine, type EngineCheckpoint } from './engine'
import type { RunLog } from './runLog'
import type { ProjectFactory, ProjectWorld } from './projectPhysics'
import type { ContactModule } from './world'

export type { ReplayReport } from './replayRun'
export type ReplayVisit = WorldVisit<ProjectWorld>

/** Run in an isolated, locked-down realm with its own package registry. Only accepts internal worker logs. */
export function reproduce(create: ProjectFactory, log: RunLog, report?: ReplayReport, compare = false, visit?: ReplayVisit) {
  if (!Number.isSafeInteger(log.end) || log.end < 0) throw new Error('Invalid replay length')
  if (visit && !(visit.stopAt <= log.end)) throw new Error('Invalid replay stop')
  clearPackages()
  const engine = create(log.scene, { hz: log.hz })
  try {
    return replayInto(engine, log, report, compare, visit)
  } finally {
    engine.dispose()
  }
}

/** Restore an internal checkpoint in an isolated simulation realm. The caller
 * owns the returned engine and can append new inputs at the restored tick. */
export function resumeCheckpoint(contacts: ContactModule, checkpoint: EngineCheckpoint): SimulationEngine {
  if (checkpoint.version !== 1) throw new Error('Unsupported checkpoint version')
  const log = structuredClone(checkpoint.log)
  if (log.cutoff || !Number.isSafeInteger(log.end) || log.end < 0) throw new Error('Invalid checkpoint log')
  const physicsPlan = log.physics === 'industrial' ? factoryPlan({ scene: log.scene }) : undefined
  const engine = new SimulationEngine(contacts, log.scene, { ...checkpoint.settings, physicsPlan, hz: log.hz, recordInputs: true })
  try {
    const result = replayInto(engine, log)
    if (result.mismatch) throw new Error(`Checkpoint diverged at step ${result.step} (${result.mismatch})`)
    if ((engine.controller?.stateHash() ?? null) !== checkpoint.plc) throw new Error('Checkpoint controller mismatch')
    if (engine.world.componentState() !== checkpoint.components) throw new Error('Checkpoint component mismatch')
    if (engine.cutoff) throw new Error('Restored recording exceeded its budget')
    engine.world.drainFlowFacts()
    return engine
  } catch (error) {
    engine.dispose()
    throw error
  }
}
