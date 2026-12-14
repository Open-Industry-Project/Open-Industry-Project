import { clearPackages } from '../core/parts/partRegistry'
import { PlcGroup } from './plcGroup'
import { applyInput, needsScan } from './runInputs'
import type { RunLog } from './runLog'
import { SimWorld, type JoltModule } from './world'

/** Run in an isolated, locked-down realm with its own package registry. Only accepts internal worker logs. */
export function reproduce(jolt: JoltModule, log: RunLog, report?: ReplayReport, compare = false, visit?: ReplayVisit) {
  if (!Number.isSafeInteger(log.end) || log.end < 0) throw new Error('Invalid replay length')
  if (visit && !(visit.stopAt <= log.end)) throw new Error('Invalid replay stop')
  clearPackages()
  let scene = log.scene
  const world = new SimWorld(jolt, scene, { hz: log.hz })
  let plc: PlcGroup | null = null
  const dt = 1 / log.hz
  let next = 0
  let checked = 0
  let visited = 0
  try {
    for (;;) {
      const step = world.stepCount
      // the state after `step` steps, before the inputs that arrived after it
      while (visit && visit.steps[visited] === step) visit.at(visit.steps[visited++]!, world, plc)
      if (visit && step === visit.stopAt && step < log.end) return { step, mismatch: null, checked, stopped: true }
      while (log.inputs[next]?.step === step) {
        const { input } = log.inputs[next++]!
        if (input.type === 'runProgram') {
          if (input.runs.some(r => r.module)) throw new Error('Cannot reproduce external controller modules')
          plc = new PlcGroup(input.runs)
        } else if (input.type === 'stopProgram') plc = null
        else {
          if (needsScan(input)) plc?.beforeStep(world, dt)
          scene = applyInput(world, scene, plc, input)
        }
      }
      if (step === log.end) break
      plc?.beforeStep(world, dt)
      const check = log.checks[checked]
      if (check?.step === step + 1) {
        if (check.plc !== (plc?.stateHash() ?? null)) {
          if (!compare) return { step: check.step, mismatch: 'plc', checked }
          if (report) report.firstPlcDifference ??= check.step
        }
        world.step()
        if (world.stateHash() !== check.world) {
          if (!compare) return { step: check.step, mismatch: 'world', checked }
          if (report) report.firstWorldDifference ??= check.step
        }
        checked++
      } else world.step()
    }
    if (next !== log.inputs.length || checked !== log.checks.length) throw new Error('Unconsumed replay data')
    const finalMatches = world.stateHash() === log.finalWorld
    if (report) {
      if (!finalMatches) report.firstWorldDifference ??= log.end
      const { facts, overflow } = world.flowFactsOf({ finish: true })
      report.events = facts.slice(0, 50)
      report.omitted = overflow + facts.length - report.events.length
      report.counts = {}
      for (const f of facts) report.counts[f.kind] = (report.counts[f.kind] ?? 0) + 1
    }
    return { step: log.end, mismatch: finalMatches ? null : 'world', checked }
  } finally {
    world.dispose()
  }
}

/** Steps to read the replayed state at, in increasing order, and the step to stop at (at most the log's end). */
export interface ReplayVisit {
  steps: readonly number[]
  stopAt: number
  at(step: number, world: SimWorld, plc: PlcGroup | null): void
}

export interface ReplayReport {
  firstPlcDifference?: number
  firstWorldDifference?: number
  counts?: Record<string, number>
  events?: import('../core/flow/flowFacts').FlowFact[]
  omitted?: number
}
