import type { ProjectJSON } from '../../src/core/project/project'
import { factoryPlan } from '../../src/sim/factoryPhysics'
import { SimulationEngine } from '../../src/sim/engine'
import { startProject } from '../../src/sim/projectRuntime'
import type { ContactModule } from '../../src/sim/world'

export function projectEngine(contacts: ContactModule, project: ProjectJSON,
  options: { signalMode?: 'indexed' | 'reference'; benchReferenceSensors?: boolean; hz?: number; scanMs?: number; replay?: boolean; perfParts?: boolean; onScan?: (ms: number) => void } = {}) {
  const { scanMs, hz, replay, ...settings } = options
  if (scanMs !== undefined) {
    const controller = project.controller && { ...project.controller,
      tasks: project.controller.tasks.map(t => ({ ...t, intervalMs: scanMs })) }
    project = { ...project, stScanMs: scanMs, controller }
  }
  // A signal benchmark compares two schedulers on identical contact and
  // device state. Normal project runs compile the whole line when possible.
  const physicsPlan = settings.signalMode ? undefined : factoryPlan(project)
  return startProject((scene, base) => new SimulationEngine(contacts, scene, { ...base, physicsPlan, ...settings, hz: hz ?? base.hz }), project, replay)
}
