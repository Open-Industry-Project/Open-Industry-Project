import type { ProjectJSON } from '../core/project/project'
import type { FixedRun, RunWorld } from './fixedRun'
import type { ProjectTestFactory } from './projectTestRunner'
import type { MotionRequests, MotionSample } from './motionReader'
import type { SimulationEngine } from './engine'
import initContacts, { type ContactModule } from './contactModule'

export type ProjectPhysics = 'rust' | 'guided' | 'industrial'
export type ProjectWorld = Omit<RunWorld, 'behaviorSignals'> & Pick<SimulationEngine['world'],
  'measurements' | 'frame' | 'recordTagChanges' | 'drainTagChanges' | 'cargoVelocities' | 'cargoMarks' | 'cargoContacts' | 'pinBody' | 'behaviorSignals'> & {
  /** Synchronous cargo checks on machines without mobile links. Use frame() to retain a sample. */
  probeFrame?(parts: readonly string[]): ReturnType<SimulationEngine['world']['probeFrame']>
  bindMotion(requests: MotionRequests): { read(): MotionSample }
  readonly physicsErrors?: SimulationEngine['world']['physicsErrors']
  /** A reusable snapshot of a fixed layout. The host restores the controller separately. */
  captureLocal?(): (() => ProjectWorld) | null
  captureContactTrial?(): { restore(): ProjectWorld; dispose(): void } | null
}
export type ProjectRunSettings = Parameters<ProjectTestFactory>[1] & { recordInputs?: boolean }
export type ProjectFactory = (scene: ProjectJSON['scene'], settings: ProjectRunSettings) => FixedRun<ProjectWorld>

/** Reconstruct the recorded layout before replay. */
export async function projectPhysics(
  load: () => Promise<ContactModule> = initContacts,
  recorded?: ProjectPhysics,
): Promise<(project: Pick<ProjectJSON, 'scene' | 'packages'>) => ProjectFactory> {
  if (recorded === 'guided') return (await import('./guidedPhysics')).guidedProject
  if (recorded === 'industrial' || recorded === undefined) {
    const [{ SimulationEngine }, { factoryPlan }, contacts] = await Promise.all([import('./engine'), import('./factoryPhysics'), load()])
    return project => {
      const physicsPlan = factoryPlan(project)
      if (!physicsPlan && recorded === 'industrial') throw Error('This recording needs an unavailable physics layout')
      return (scene, settings) => new SimulationEngine(contacts, scene, { ...settings, physicsPlan })
    }
  }
  if (recorded !== 'rust') throw Error('Unknown recording physics ' + recorded)
  const [{ contactFactory }, contacts] = await Promise.all([import('./engine'), load()])
  return () => contactFactory(contacts)
}
