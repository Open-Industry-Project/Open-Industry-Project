// The shared runner chooses the engine. The editor owns cancellation and progress.

import type { ProjectJSON } from '../../core/project/project'
import { testSeries } from '../../sim/apiTests'
import type { PlcModule } from '../../plc/moduleProgram'
import { runStopped, testName } from './projectTestsRun'
import type { ProjectTestRun, ProjectTestsOptions } from './projectTestsRun'
import { testFactsView } from './testFacts'

/**
 * Run every test the project carries, oldest-first, reporting each verdict as it finishes.
 *
 * Each spec steps a fresh world synchronously, which is deterministic and blocks this realm for the length of
 * the spec. Specs are separated by a macrotask, so a page that runs them can paint the verdict before, and a run
 * whose `signal` has fired stops there, rejecting with `runStopped`.
 */
export async function runProjectTestsHere(
  project: ProjectJSON,
  onVerdict?: (run: ProjectTestRun, done: number, total: number) => void,
  opts?: ProjectTestsOptions,
  signal?: AbortSignal,
  compiled?: { module: PlcModule; onStep: () => void },
): Promise<ProjectTestRun[]> {
  const specs = project.tests ?? []
  if (specs.length === 0) return []
  const trials = await testSeries(project, specs, opts, compiled)
  try {
    const runs: ProjectTestRun[] = []
    for (const [i, spec] of specs.entries()) {
      // yield first, so a page paints "running" (and each finished row) before the next spec blocks it
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (signal?.aborted) throw runStopped()
      let run: ProjectTestRun
      try {
        const { result: { facts, factsOverflow, ...result }, trace, cargo, cargoMissed } = await trials.run(spec)
        run = {
          name: testName(spec, i),
          ok: result.ok,
          result,
          facts: testFactsView(result.checks, facts, factsOverflow, spec.duration, project.scene.ignoredEvents),
          ...(trace ? { trace } : {}),
          ...(cargo ? { cargo, cargoMissed } : {}),
        }
      } catch (e) {
        run = { name: testName(spec, i), ok: false, error: e instanceof Error ? e.message : String(e) }
      }
      runs.push(run)
      onVerdict?.(run, runs.length, specs.length)
    }
    return runs
  } finally { trials.dispose() }
}
