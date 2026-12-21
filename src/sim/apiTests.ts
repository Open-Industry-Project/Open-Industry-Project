import { hasUncachedScripts, prepareScriptCompiler } from '../core/parts/oipBackend'
import { withProjectPackages } from '../core/parts/partRegistry'
import type { ProjectJSON } from '../core/project/project'
import { validateTestSpec, type TestSpec } from '../core/project/projectTest'
import { trialSteps } from '../core/project/testVariants'
import { toSimRate } from '../core/types'
import { prepareProgramCompiler, programCompilerReady } from '../plc/controllerCompiler'
import type { PlcModule } from '../plc/moduleProgram'
import type { PlanCache } from './apiPlans'
import type { ExperimentOptions } from './experiments'
import { linkedProjectTrials } from './linkedTrials'
import { projectPhysics } from './projectPhysics'
import type { RunTiming } from './projectTestRunner'
import type { projectTrials } from './projectTrials'

type Samples = Pick<ExperimentOptions, 'trace' | 'cargo'>

/** The UI can yield or cancel between trials. A headless client can run
 * the same series without timers or progress messages. */
export async function testSeries(project: ProjectJSON, specs: readonly TestSpec[], options?: Samples,
  compiled?: { module: PlcModule; onStep: () => void }, cache?: PlanCache) {
  const native = !compiled
    ? await linkedProjectTrials(project, specs, cache && specs === project.tests ? () => cache.linked(project) : undefined)
    : undefined
  let execute: ReturnType<typeof projectTrials> | undefined
  async function scriptHost() {
    if (execute) return execute
    const needsProgram = !compiled && (project.stProgram?.trim() || project.controller?.devices?.length)
    const [{ commonTrialStep, projectTrials }, create] = await Promise.all([
      import('./projectTrials'),
      cache ? (p: ProjectJSON) => cache.factory(p) : projectPhysics(),
      hasUncachedScripts(project.packages) || hasUncachedScripts(project.scene.packages) ? prepareScriptCompiler() : undefined,
      needsProgram && !programCompilerReady() ? prepareProgramCompiler() : undefined,
    ])
    const step = !compiled ? commonTrialStep(specs, toSimRate(project.simHz)) : 0
    execute = projectTrials(await create(project), project, specs[0]!, { ...options, step, compiled, kept: cache?.kept ?? new Map() })
    return execute
  }
  return {
    async run(spec: TestSpec, timing?: RunTiming) {
      const observed = native?.(spec, timing, options)
      if (observed) {
        const { traces, cargo, cargoMissed, ...result } = observed
        return { result, trace: traces?.[0], cargo, cargoMissed }
      }
      const trial = await scriptHost()
      return cache ? withProjectPackages(project, () => trial(spec, undefined, timing)) : trial(spec)
    },
    dispose: () => execute?.dispose(),
  }
}

export async function runTests(project: ProjectJSON, cache: PlanCache, options: Samples & { specs?: TestSpec[] }) {
  const specs = options.specs?.map((s, i) => {
    const checked = validateTestSpec(s)
    if (!checked.ok) throw Error('specs[' + i + ']: ' + checked.errors.join('; '))
    return checked.spec
  }) ?? project.tests
  if (!specs?.length) throw Error('This project has no tests. Supply specs or save a test in a draft.')
  for (const spec of specs) trialSteps(spec, toSimRate(project.simHz))
  const { trace, cargo } = options
  const suite = await testSeries(project, specs, { trace, cargo }, undefined, cache)
  const results = []
  try {
    for (const [index, spec] of specs.entries()) {
      const timing = { simMs: 0, checkMs: 0, setupMs: 0 }
      const name = spec.name ?? 'test-' + (index + 1)
      try {
        const trial = await suite.run(spec, timing)
        results.push({ index, name, ok: trial.result.ok, ...trial, timing })
      } catch (error) {
        results.push({ index, name, ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { passed: results.every(r => r.ok), results }
  } finally {
    suite.dispose()
  }
}
