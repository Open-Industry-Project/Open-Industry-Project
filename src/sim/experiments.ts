import { ignoredEvent } from '../core/flow/eventRules'
import { isCargoPart } from '../core/frame'
import { editPartParams } from '../core/parts/partEdit'
import { withProjectPackages } from '../core/parts/partRegistry'
import type { ProjectJSON } from '../core/project/project'
import { probePartErrors, validateTestSpec, type TestSpec } from '../core/project/projectTest'
import { testVariant, trialSteps } from '../core/project/testVariants'
import { lineMeasurements } from '../core/simCore'
import { toSimRate } from '../core/types'
import type { PlanCache } from './apiPlans'
import { trialOutcome } from './linkedTrials'
import { validateUse } from './projectTestActions'
import type { ProjectTestEngine } from './projectTestRunner'
import type { projectTrials } from './projectTrials'

export type Variant = Pick<TestSpec, 'inputs' | 'uses' | 'actions' | 'faults'> & {
  name: string
  params?: Record<string, Record<string, unknown>>
}

export interface ExperimentOptions {
  test?: TestSpec
  seconds?: number
  cargo?: readonly number[]
  trace?: readonly string[]
}

export interface ExperimentBatch extends ExperimentOptions {
  project: ProjectJSON
  variants: Variant[]
  jobs: number
}

export interface TrialResources extends Pick<PlanCache, 'factory' | 'kept'> {
  linked?: PlanCache['linked']
}

// The first intervention is a candidate. TrialPrefix verifies the full
// normalized schedule before restoring observations or mutable state.
export function sharedStart(variants: Variant[], jobs: number) {
  let first = Infinity
  let count = 0
  for (const v of variants) {
    if (Object.keys(v.params ?? {}).length || v.faults?.length) continue
    let at = Infinity
    for (const events of [v.inputs, v.uses, v.actions]) {
      if (Array.isArray(events)) for (const e of events) {
        if (Number.isFinite(e?.at)) at = Math.min(at, e.at)
      }
    }
    if (at > 0) {
      count++
      first = Math.min(first, at)
    }
  }
  return count > jobs && Number.isFinite(first) ? first : 0
}

export function experimentSpec(project: ProjectJSON, { test, seconds, cargo }: ExperimentOptions) {
  if (test !== undefined && seconds !== undefined) throw Error('Choose a test or a duration')
  const checked = validateTestSpec(test ?? { duration: seconds ?? 10, checks: [] }, { allowEmptyChecks: test === undefined })
  if (!checked.ok) throw Error(checked.errors.join('; '))
  const hz = toSimRate(project.simHz)
  const steps = trialSteps(checked.spec, hz)
  if (cargo?.some(t => !Number.isFinite(t) || t < 0 || t > steps / hz + 1e-9)) throw Error('Invalid cargo sample time for this run')
  return checked.spec
}

function finalState({ world, controller }: ProjectTestEngine) {
  return {
    hz: world.hz, steps: world.stepCount, measurements: world.measurements(),
    worldHash: world.stateHash(), plcHash: controller?.stateHash() ?? null,
    ...(world.physicsErrors?.steps && { physicsErrors: { ...world.physicsErrors } }),
  }
}

/** Share the bound Rust plan within each lane, or a verified prefix and
 * idle controller cache for scripts. Parameter edits require a fresh layout. */
export function experimentRunner(project: ProjectJSON, request: ExperimentOptions, resources: TrialResources, branchAt = 0) {
  const spec = experimentSpec(project, request)
  const index = new Map(project.scene.parts.map((part, i) => [part.id, i]))
  const hz = toSimRate(project.simHz)
  const step = Math.ceil((branchAt - 1e-9) * hz)
  const options = { kept: resources.kept, trace: request.trace, cargo: request.cargo }
  let baseTrials: ReturnType<typeof projectTrials> | undefined
  function prepare(variant: Variant) {
    const { params = {}, ...events } = variant
    const plan = testVariant(spec, events, hz)
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw Error('Expected params keyed by part id')
    const edits = Object.entries(params)
    const parts = edits.length ? project.scene.parts.slice() : project.scene.parts
    const warnings: string[] = []
    for (const [id, values] of edits) {
      const i = index.get(id)
      if (i === undefined) throw Error(`Unknown part "${id}"`)
      const part = parts[i]!
      if (part.type !== 'part') throw Error(`"${id}" has no package parameters`)
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error(`Expected a parameter object for "${id}"`)
      try {
        const notes: string[] = []
        const edit = editPartParams(part, values, notes)
        parts[i] = { ...part, params: edit.params }
        for (const note of notes) warnings.push(`${id}: ${note}`)
      } catch (error) {
        throw Error(`${id}: ${error instanceof Error ? error.message : error}`, { cause: error })
      }
    }
    const scene = edits.length ? { ...project.scene, parts } : project.scene
    const source = edits.length ? { ...project, scene } : project
    const errors = probePartErrors(parts, plan.checks)
    if (errors.length) throw Error(errors.join('; '))
    for (const [i, u] of (plan.uses ?? []).entries()) validateUse(parts, u.part, u.link, `uses[${i}]`)
    for (const action of plan.actions ?? []) {
      if ('partId' in action) {
        const i = index.get(action.partId)
        if (i === undefined || !isCargoPart(parts[i]!)) throw Error('Missing cargo for recorded action on ' + action.partId)
      }
    }
    return { source, plan, warnings }
  }
  async function linked(source: ProjectJSON, plan: TestSpec) {
    if (!resources.linked || source.module || plan.uses?.some(u => u.link !== undefined)) return
    let bound
    try {
      bound = await resources.linked(source)
    } catch (error) {
      const { ProjectRejected } = await import('./webProject')
      if (error instanceof ProjectRejected) return
      throw error
    }
    // Once bound, a failed check or a runtime error belongs to this trial.
    const verdict = bound.experiment(plan, { trace: request.trace, cargo: request.cargo })
    const { steps, hz, production: { spawned, live, completed, cycleSeconds } } = verdict
    const final: ReturnType<typeof finalState> = {
      steps, hz, measurements: lineMeasurements(steps / hz, spawned, live, completed, cycleSeconds),
      worldHash: verdict.final.world, plcHash: verdict.final.plc,
    }
    return { result: trialOutcome(plan, verdict), trace: verdict.traces?.[0], cargo: verdict.cargo, final }
  }
  async function general(source: ProjectJSON, plan: TestSpec) {
    let run = source === project ? baseTrials : undefined
    if (!run) {
      const [factory, { projectTrials }] = await Promise.all([resources.factory(source), import('./projectTrials')])
      run = projectTrials(factory, source, spec, source === project ? { ...options, step } : options)
      if (source === project) baseTrials = run
    }
    let final!: ReturnType<typeof finalState>
    const trial = withProjectPackages(source, () => run(plan, engine => { final = finalState(engine) }))
    return { ...trial, final }
  }
  async function execute(variant: Variant) {
    const { source, plan, warnings } = withProjectPackages(project, () => prepare(variant))
    const trial = await linked(source, plan) ?? await general(source, plan)
    const { result, final } = trial
    const counts: Record<string, number> = {}
    let ignored = 0
    for (const fact of result.facts) {
      if (ignoredEvent(source.scene.ignoredEvents, fact)) ignored++
      else counts[fact.kind] = (counts[fact.kind] ?? 0) + 1
    }
    return {
      name: variant.name, ok: result.ok, ...final, flow: { counts, ignored, overflow: result.factsOverflow },
      ...(result.checks.length && { checks: result.checks.map(({ check: _check, ...outcome }) => outcome) }),
      ...(warnings.length && { warnings }),
      ...(trial.trace && { trace: trial.trace }), ...(trial.cargo && { cargo: trial.cargo }),
    }
  }
  return {
    async run(variant: Variant) {
      try {
        return await execute(variant)
      } catch (error) {
        return { name: variant.name, ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    },
    dispose: () => baseTrials?.dispose(),
  }
}

export type ExperimentResult = Awaited<ReturnType<ReturnType<typeof experimentRunner>['run']>>
export interface ParallelExperiments {
  run(batch: ExperimentBatch, session: string): Promise<ExperimentResult[]>
  release?(session: string): Promise<void>
}

export async function runExperiments(batch: ExperimentBatch, resources: TrialResources,
  parallel?: (batch: ExperimentBatch) => Promise<ExperimentResult[]>) {
  const { project, variants, jobs } = batch
  const names = new Set<string>()
  for (const variant of variants) {
    if (!variant.name.trim() || names.has(variant.name)) throw Error(`Expected a unique variant name, received "${variant.name}"`)
    names.add(variant.name)
  }
  if (jobs > 1) {
    if (!parallel) throw Error('This host has no parallel experiment workers')
    experimentSpec(project, batch)
    return parallel(batch)
  }
  const runner = experimentRunner(project, batch, resources, sharedStart(variants, jobs))
  try {
    const results: ExperimentResult[] = []
    for (const variant of variants) results.push(await runner.run(variant))
    return results
  } finally {
    runner.dispose()
  }
}
