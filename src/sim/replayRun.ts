import { recordingInstance, type ReplayHost } from '../core/replayModule'
import type { FixedRun, RunWorld } from './fixedRun'
import { PlcGroup } from './plcGroup'
import type { RunLog } from './runLog'

/** Position just after a verified checkpoint, before inputs for this step. */
export interface ReplayPosition {
  step: number
  next: number
  checked: number
}

interface Plan {
  memory: { buffer: ArrayBuffer }
  plan_data(inputs: number, checks: number, probes: number): number
  plan_plc(expected: number, actual: number, compare: number): number
  plan_run(from: number, next: number, checked: number, stop: number, end: number, finalWorld: number, compare: number): number
}

// The outcome codes in recording/src/plan.rs distinguish a failed check from a completed comparison.
const FINISHED = 0, STOPPED = 1, PLC_MISMATCH = 2, WORLD_MISMATCH = 3, FINAL_MISMATCH = 4

// A short seek only needs the interval between the restored state and the last verification.
function through(rows: { step: number }[], from: number, stop: number): number {
  let end = rows.length
  while (from < end) {
    const mid = Math.floor((from + end) / 2)
    if (rows[mid]!.step <= stop) from = mid + 1
    else end = mid
  }
  return end
}

function schedule(plan: Plan, log: RunLog, next: number, checked: number, stop: number, probes: readonly number[]) {
  const inputs = (stop < log.end ? through(log.inputs, next, stop) : log.inputs.length) - next
  const checks = (stop < log.end ? through(log.checks, checked, stop) : log.checks.length) - checked
  const ptr = plan.plan_data(inputs, checks, probes.length)
  // The Wasm driver reuses the two counts for its result.
  const size = 2 + inputs + 3 * checks + probes.length
  const data = new Float64Array(plan.memory.buffer, ptr, size)
  data[0] = inputs
  data[1] = checks
  let offset = 2
  for (let i = 0; i < inputs; i++) {
    const { step } = log.inputs[next + i]!
    if (typeof step !== 'number') throw Error('Invalid replay input step')
    data[offset++] = step
  }
  for (let i = 0; i < checks; i++) {
    const { step, plc, world } = log.checks[checked + i]!
    if (typeof step !== 'number' || !Number.isFinite(world) || (plc !== null && !Number.isFinite(plc)))
      throw Error('Invalid replay checkpoint')
    data[offset++] = step
    data[offset++] = plc ?? NaN
    data[offset++] = world
  }
  data.set(probes, offset)
  return data
}

/** Replay into a fresh engine or a verified copy from this same log. */
export function replayInto<W extends RunWorld>(engine: FixedRun<W>, log: RunLog, report?: ReplayReport,
  compare = false, visit?: ReplayVisit<W>, position?: ReplayPosition) {
  const { world } = engine
  if (log.physics !== engine.physics) throw Error('Recording and replay physics differ')
  if (world.stepCount !== (position?.step ?? 0) || world.hz !== log.hz) throw Error('Replay needs a fresh world with the recorded step rate')
  if (!Number.isSafeInteger(log.end) || log.end < 0) throw Error('Invalid replay length')
  if (!Number.isFinite(log.finalWorld)) throw Error('Invalid final world hash')
  const stop = visit?.stopAt ?? log.end
  if (!Number.isSafeInteger(stop) || stop < world.stepCount || stop > log.end) throw Error('Invalid replay stop')
  const next = position?.next ?? 0
  const checked = position?.checked ?? 0
  if (position) {
    const check = log.checks[checked - 1]
    if (!Number.isSafeInteger(next) || next < 0 || next > log.inputs.length || !check ||
      check.step !== position.step || check.world !== world.stateHash() || check.plc !== (engine.controller?.stateHash() ?? null) ||
      (log.inputs[next - 1]?.step ?? -1) >= position.step || (log.inputs[next]?.step ?? Infinity) < position.step)
      throw Error('Restored checkpoint differs from the recording')
  }
  const host: ReplayHost = {
    tick(check, expected, compare) {
      if (!check) return Number(engine.step())
      let result = 0
      // A rejected scan stops the tick before physics. A comparison can still advance.
      const advanced = engine.step(false, hash => {
        result = plan.plan_plc(expected, hash ?? NaN, compare)
        return !!result
      })
      return advanced ? result : 0
    },
    input(index) {
      visit?.beforeInput?.(index)
      engine.input(log.inputs[index]!.input)
    },
    world: () => world.stateHash(),
    checkpoint(step, next, checked) { visit?.checkpoint?.({ step, next, checked }) },
    probe(step) {
      const plc = engine.controller
      visit?.at(step, world, plc instanceof PlcGroup ? plc : null)
    },
    difference(step, plc) {
      if (!report) return
      if (plc) report.firstPlcDifference ??= step
      else report.firstWorldDifference ??= step
    },
  }
  const plan = recordingInstance(host) as Plan
  const data = schedule(plan, log, next, checked, stop, visit?.steps ?? [])
  const status = plan.plan_run(world.stepCount, next, checked, stop, log.end, log.finalWorld, Number(compare))
  const step = data[0]!, count = data[1]!
  if (status === STOPPED) return { step, mismatch: null, checked: count, stopped: true }
  if (status === PLC_MISMATCH) return { step, mismatch: 'plc', checked: count }
  if (status === WORLD_MISMATCH) return { step, mismatch: 'world', checked: count }
  if (status !== FINISHED && status !== FINAL_MISMATCH) throw Error('Unconsumed replay data')
  if (report) {
    const { facts, overflow } = world.flowFactsOf({ finish: true })
    report.events = facts.slice(0, 50)
    report.omitted = overflow + facts.length - report.events.length
    report.counts = {}
    for (const f of facts) report.counts[f.kind] = (report.counts[f.kind] ?? 0) + 1
  }
  return { step, mismatch: status === FINISHED ? null : 'world', checked: count }
}

/** Steps to read the replayed state at, in increasing order, and the step to stop at (at most the log's end). */
export interface ReplayVisit<W> {
  beforeInput?(index: number): void
  steps: readonly number[]
  stopAt: number
  at(step: number, world: W, plc: PlcGroup | null): void
  checkpoint?(position: ReplayPosition): void
}

export interface ReplayReport {
  firstPlcDifference?: number
  firstWorldDifference?: number
  counts?: Record<string, number>
  events?: import('../core/flow/flowFacts').FlowFact[]
  omitted?: number
}
