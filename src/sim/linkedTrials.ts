import { testTiming } from '../core/observationModule'
import type { ProjectJSON } from '../core/project/project'
import { probePartErrors, TestEvaluator, type TestSpec } from '../core/project/projectTest'
import { trialSteps } from '../core/project/testVariants'
import { encodeWorldCommand } from '../core/replayState'
import { toSimRate } from '../core/types'
import type { ProjectTestOutcome, RunTiming } from './projectTestRunner'
import type { openWebProject, ProjectVerdict, TrialObservations, TrialSamples } from './webProject'

export function trialOutcome(spec: TestSpec, verdict: ProjectVerdict): ProjectTestOutcome {
  const result = TestEvaluator.fromReport(spec, verdict.report)
  if (verdict.ok !== result.ok) throw Error('Inconsistent project test verdict')
  return { ...result, facts: verdict.facts, factsOverflow: verdict.factsOverflow }
}

async function bindTrials(project: ProjectJSON, specs: readonly TestSpec[],
  savedPlan?: () => ReturnType<typeof openWebProject>, onRequest?: () => void) {
  const { openWebProject } = await import('./webProject')
  let bound
  try {
    bound = savedPlan ? await savedPlan() : await openWebProject(encodeWorldCommand({ ...project, tests: specs }),
      { module: !!project.module, onRequest })
  } catch (error) {
    // A sandbox callback, unsupported layout or unavailable Wasm asset
    // can still run in the script host. A trap must surface as a failure.
    if (error instanceof WebAssembly.RuntimeError) throw error
    return
  }
  if (bound.summary.tests !== specs.length) throw Error('Project test count changed during binding')
  // Once bound, the engine owns the trial, including any execution error.
  return bound
}

/** --seconds can shorten a saved timeline. Keep the original input list
 * for the report and submit only events a step can actually sample. */
export function flowTimeline(project: ProjectJSON, spec: TestSpec): TestSpec {
  const timing = testTiming()
  const hz = toSimRate(project.simHz)
  const steps = timing.steps(spec.duration, hz)
  const visible = (e: { at: number }) => e.at < spec.duration && timing.first_step(e.at, hz) < steps
  const timeline = {
    ...spec,
    inputs: spec.inputs?.filter(visible),
    uses: spec.uses?.filter(visible),
    actions: spec.actions?.filter(visible),
    faults: spec.faults?.filter(visible),
  }
  trialSteps(timeline, hz)
  return timeline
}

/** A flow timeline has no assertions. Saved tests require at least one. */
export async function linkedFlowTrial(project: ProjectJSON, spec: TestSpec, cargo?: readonly number[]) {
  const world = await bindTrials(project, [])
  if (!world) return
  const timeline = flowTimeline(project, spec)
  if (timeline.uses?.some(u => u.link !== undefined)) return
  const verdict = world.experiment(timeline, cargo && { cargo })
  return { ...trialOutcome(timeline, verdict), cargo: verdict.cargo }
}

/** Bind the selected tests once. A spec can come from the project or a
 * separate test file. Only the selected order is sent to the engine. `onRequest` is called as a controller
 * module is asked for each scan. */
export async function linkedProjectTrials(project: ProjectJSON, specs: readonly TestSpec[],
  savedPlan?: () => ReturnType<typeof openWebProject>, onRequest?: () => void) {
  if (specs.length === 0) return
  const world = await bindTrials(project, specs, savedPlan, onRequest)
  if (!world) return
  const indices = new Map(specs.map((spec, i) => [spec, i + 1]))
  return (spec: TestSpec, timing?: RunTiming, observations?: TrialObservations): (ProjectTestOutcome & TrialSamples) | undefined => {
    const index = indices.get(spec)
    if (!index) throw Error('Unbound project test')
    const errors = probePartErrors(project.scene.parts, spec.checks)
    if (errors.length) throw Error(errors.join('; '))
    // Only the script worker delivers Use to individual hand-device links.
    if (spec.uses?.some(u => u.link !== undefined)) return
    const start = performance.now()
    const verdict = world.test(index, undefined, observations)
    const finished = performance.now()
    const result = trialOutcome(spec, verdict)
    if (timing) {
      timing.simMs = finished - start
      timing.checkMs = performance.now() - finished
    }
    return {
      ...result,
      ...(verdict.traces && { traces: verdict.traces }),
      ...(verdict.cargo && { cargo: verdict.cargo, cargoMissed: verdict.cargoMissed }),
    }
  }
}
