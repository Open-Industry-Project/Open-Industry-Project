import { serializeProject, type ProjectJSON } from '../core/project/project'
import { withProjectPackages } from '../core/parts/partRegistry'
import type { LocalPlcLink } from '../plc/link/plcLink'
import { type ProjectFactory, projectPhysics } from './projectPhysics'
import type { openWebProject, ProjectRejected } from './webProject'

type Compiler = Awaited<ReturnType<typeof projectPhysics>>
type LinkedPlan = Awaited<ReturnType<typeof openWebProject>>

/** Sessions in one serial host can share a contact module. A linked Rust
 * world has its own physics and never needs the script host. */
export function deferredPhysics() {
  let compile: Compiler | undefined
  return async () => compile ??= await projectPhysics()
}

/** One cache per serial execution lane. Only idle PLCs can be restarted.
 * A plan closes over the layout, never a world's contacts or PLC memory. */
export class PlanCache {
  readonly kept = new Map<string, LocalPlcLink>()
  private readonly layouts = new WeakMap<ProjectJSON['scene']['parts'], {
    library: ProjectJSON['packages']
    embedded: ProjectJSON['packages']
    factory: ProjectFactory
  }>()
  private builds = 0
  private hits = 0
  private readonly linkedPlans = new WeakMap<ProjectJSON, LinkedPlan | ProjectRejected>()
  private linkedBuilds = 0
  private linkedHits = 0

  constructor(private readonly physics = deferredPhysics()) {}

  /** A Rust plan also binds the test list, program and clocks. Only share
   * one for the same immutable revision, including across test and start. */
  async linked(project: ProjectJSON): Promise<LinkedPlan> {
    const found = this.linkedPlans.get(project)
    if (found instanceof Error) throw found
    if (found) {
      this.linkedHits++
      return found
    }
    const { openWebProject, ProjectRejected } = await import('./webProject')
    try {
      const plan = await openWebProject(new TextEncoder().encode(serializeProject(project, { pretty: false })), { module: !!project.module })
      this.linkedPlans.set(project, plan)
      this.linkedBuilds++
      return plan
    } catch (error) {
      // A script callback will need the general host on every trial.
      // Allow retries for transient module loading failures.
      if (error instanceof ProjectRejected) this.linkedPlans.set(project, error)
      throw error
    }
  }

  async factory(project: ProjectJSON): Promise<ProjectFactory> {
    // factoryPlan reads only these three collections. A new program, test
    // schedule or clock can reuse the layout. The run binds its own clock.
    const { scene: { parts, packages: embedded }, packages: library } = project
    const found = this.layouts.get(parts)
    if (found && found.library === library && found.embedded === embedded) {
      this.hits++
      return found.factory
    }
    const compile = await this.physics()
    const factory = withProjectPackages(project, () => compile(project))
    this.builds++
    this.layouts.set(parts, { library, embedded, factory })
    return factory
  }

  // Discard old source revisions after a series of program edits. A large
  // controller group can still lease all of its links during a run.
  trim() {
    while (this.kept.size > 64) this.kept.delete(this.kept.keys().next().value!)
  }

  stats() {
    return { layoutBuilds: this.builds, layoutHits: this.hits, idleControllers: this.kept.size,
      linkedBuilds: this.linkedBuilds, linkedHits: this.linkedHits }
  }
}
