import type { ProjectJSON } from '../../core/project/project'
import type { TestSpec } from '../../core/project/projectTest'
import { factoryPlan } from '../../sim/factoryPhysics'
import { SimulationEngine } from '../../sim/engine'
import { runProjectTestWithEngine, type ProjectTestOptions, type ProjectTestOutcome } from '../../sim/projectTestRunner'
import type { ContactModule } from '../../sim/worldTypes'

export { resolveFaults, runProjectTestWithEngine, type Lockstep, type ProjectTestOutcome, type RunTiming,
  type ProjectTestEngine, type ProjectTestFactory } from '../../sim/projectTestRunner'

/** Run an editor or CLI test with the same engine as Play. */
export function runProjectTest(
  contacts: ContactModule,
  project: ProjectJSON,
  spec: TestSpec,
  opts?: ProjectTestOptions,
): ProjectTestOutcome {
  const physicsPlan = factoryPlan(project)
  return runProjectTestWithEngine((scene, settings) => new SimulationEngine(contacts, scene, { ...settings, physicsPlan }), project, spec, opts)
}
