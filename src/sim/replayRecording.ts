import { projectPhysics } from './projectPhysics'
import { prepareReplayScripts } from './scriptCompiler'
import { replayResult, type RetestProgram } from './retest'
import type { RunLog } from './runLog'
import { probeReplays, stateAt, type StateProbe } from './stateAt'

/** Replay a recorded project in a worker or the CLI. Interventions need no solver. */
export async function replayRecording(log: RunLog, load?: Parameters<typeof projectPhysics>[0], probe?: StateProbe, program?: RetestProgram) {
  const { analyzeRecording } = await import('./replayAnalysis')
  const linked = await analyzeRecording(log, probe, program)
  return linked ? { physics: log.physics, ...linked } : replayInScriptHost(log, load, probe, program)
}

export async function replayInScriptHost(log: RunLog, load?: Parameters<typeof projectPhysics>[0], probe?: StateProbe, program?: RetestProgram) {
  const { physics } = log
  if (probe && !probeReplays(probe)) return { physics, ...stateAt(null, log, probe) }
  if (!physics) throw Error('Recording is missing its physics solver')
  const [compile] = await Promise.all([projectPhysics(load, physics), prepareReplayScripts(log)])
  const create = compile({ scene: log.scene })
  const result = probe ? stateAt(create, log, probe) : replayResult(create, log, program)
  return { physics, ...result }
}
