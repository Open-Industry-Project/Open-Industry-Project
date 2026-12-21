// The repository CLI and the standalone runner use the same project loader and test hosts.
import { withProjectPackages } from '../../core/parts/partRegistry'
import type { ProjectJSON } from '../../core/project/project'
import type { TestSpec } from '../../core/project/projectTest'
import { PlanCache } from '../../sim/apiPlans'
import { flowTimeline, linkedFlowTrial } from '../../sim/linkedTrials'
import type { ProjectTestOptions } from '../../sim/projectTestRunner'

export { folderFilesToProject } from '../../core/project/projectFolder'
export { validateTestSpec, TraceRecorder, formatTrace } from '../../core/project/projectTest'
export { CargoSnapshots } from '../../core/project/projectProbe'
export { moduleOf } from '../../plc/moduleManifest'
export { projectModule, validateProjectModule } from '../../core/project/projectModule'
export { linkedProjectTrials } from '../../sim/linkedTrials'
export { ignoredEvent } from '../../core/flow/eventRules'
export { FLOW_FACT_KINDS, formatFlowFact, summarizeFlowFacts } from '../../core/flow/flowFacts'
export { validatePart, formatPartDiagnostics } from '../../sim/validatePart'
export { lockdownRealm } from '../../core/realmLockdown'
export { junitReport } from '../../core/project/junitReport'

// The app's built-in parts, built, registered and declared as the editor does at boot: a project saved in format 3
// names them by id and keeps no copy.
export { registerBundledPackages as declareBuiltInParts } from '../parts/bundledExamples'

/** One serial worker can reuse a bound layout. A linked test already has
 * its own contact solver and never loads this runner. */
export function scriptTestRunner() {
  const plans = new PlanCache()
  return async (project: ProjectJSON, spec: TestSpec, options?: ProjectTestOptions) => {
    const [create, { runProjectTestWithEngine }] = await Promise.all([
      plans.factory(project), import('../../sim/projectTestRunner'),
    ])
    return withProjectPackages(project, () => runProjectTestWithEngine(create, project, spec, options))
  }
}

/** A shortened flow run observes the same event boundaries on either host. */
export async function flowTrial(project: ProjectJSON, spec: TestSpec) {
  const linked = await linkedFlowTrial(project, spec)
  return linked ?? scriptTestRunner()(project, flowTimeline(project, spec))
}
