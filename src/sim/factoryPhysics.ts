import type { ProjectJSON } from '../core/project/project'
import { compileBeltLine, type BeltState } from './beltEngine'
import { beltLibrary, projectSpec } from './beltProject'
import { guidedLayout } from './guidedLayout'
import { guidedKernel, GuidedSolver } from './guidedPhysics'
import type { PhysicsPlan } from './physicsStep'

/** Compile the project's verified implementations and layout together.
 * Arbitrary scripts or non-planar machinery require general contact. */
export function factoryPlan(project: Pick<ProjectJSON, 'scene' | 'packages'>): PhysicsPlan | undefined {
  try {
    const library = beltLibrary(project)
    const spec = projectSpec(project, library)
    const layout = guidedLayout(spec)
    const build = compileBeltLine(spec)
    const authored = new Set(spec.authored?.map(b => b.id))
    let deviceCount = 0, rigCount = 0
    for (const part of project.scene.parts) {
      if (part.type !== 'part' || authored.has(part.id)) continue
      deviceCount++
      if (library.get(part.packageId)!.geometry.kind === 'rig') rigCount++
    }
    const eyes = new Set(spec.eyes.filter(e => !e.measurement && e.tag).map(e => e.tag))
    function plan(saved?: { state: BeltState; restore: () => GuidedSolver }): PhysicsPlan {
      return (scene, host) => {
        const solver = saved?.restore() ?? new GuidedSolver(layout, host.hz, guidedKernel(), true)
        const line = build(scene, { hz: host.hz }, solver, saved?.state, host)
        return Object.assign(line, {
          deviceCount, rigCount, authored, eyes,
          writeVelocity: solver.writeVelocity.bind(solver),
          capturePlan() {
            // SDK script closures can only restart by replaying their inputs.
            if (spec.controls) return null
            return { scene, physicsPlan: plan({ state: line.captureState(), restore: solver.capture() }) }
          },
        })
      }
    }
    return plan()
  } catch {
    return
  }
}
