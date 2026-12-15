import { dialectRefusal, isKnownDialect } from '../../src/core/dialect'
import { definitionsUsedBy } from '../../src/core/parts/partPackage'
import { getPackage, registerPackage, registerScenePackages } from '../../src/core/parts/partRegistry'
import type { ProjectJSON } from '../../src/core/project/project'
import { controllerFor, runnableSource } from '../../src/plc/controller'
import { LocalPlcLink } from '../../src/plc/link/plcLink'
import { wiredBindings } from '../../src/plc/wiring'
import { SimulationEngine } from '../../src/sim/engine'
import type { JoltModule } from '../../src/sim/world'

/** The CLI declares built-ins before validation. An embedded definition
 * loses to the project's library, as in the editor. */
export function projectEngine(jolt: JoltModule, project: ProjectJSON,
  options: { benchWorkers?: number; hz?: number; scanMs?: number; replay?: boolean; perfParts?: boolean; onScan?: (ms: number) => void } = {}) {
  const { scene, stProgram, stDialect } = project
  if (stProgram?.trim() && !isKnownDialect(stDialect)) throw new Error(dialectRefusal(stDialect))
  for (const pkg of project.packages ?? []) registerPackage(pkg, true)
  registerScenePackages(scene.packages)
  const hz = options.hz ?? project.simHz ?? 60
  const scanMs = options.scanMs ?? project.stScanMs ?? 10
  const controller = project.controller && options.scanMs !== undefined
    ? { ...project.controller, tasks: project.controller.tasks.map(k => ({ ...k, intervalMs: scanMs })) }
    : project.controller
  const initial = options.replay ? { ...scene, packages: definitionsUsedBy(scene.parts, getPackage) } : scene
  const engine = new SimulationEngine(jolt, initial, { hz, benchWorkers: options.benchWorkers, perfParts: options.perfParts, recordInputs: options.replay, onScan: options.onScan })
  try {
    if (stProgram?.trim()) {
      const source = runnableSource(stProgram, controllerFor(stProgram, controller, scanMs))
      const declared = new LocalPlcLink(source)
      const wired = wiredBindings(scene.parts, declared)
      engine.input({ type: 'setDrivenTags', tags: declared.withBindings(wired).outputs })
      engine.input({ type: 'runProgram', runs: [{ controller: null, source, periodSec: scanMs / 1000, wired }] })
    }
    return engine
  } catch (error) {
    engine.dispose()
    throw error
  }
}
