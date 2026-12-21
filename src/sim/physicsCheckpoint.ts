import type { CargoRegistry } from './cargoRegistry'
import type { CargoFlow } from './cargoFlow'
import type { RigidWorld } from './rigidWorld'
import type { ContactModule, StepClock } from './worldTypes'

interface PhysicsTarget {
  J: ContactModule
  system: RigidWorld
  cargo: CargoRegistry
  flow: CargoFlow
  clock: StepClock
}

/** The recorder owns native storage. Rewind before every read, including
 * the first, so one checkpoint supports independent branches. */
export function capturePhysics({ J, system, cargo, flow, clock }: PhysicsTarget) {
  const restoreRows = cargo.captureRows()
  const restoreFlow = flow.captureFlow()
  const step = clock.step
  const state = system.checkpoint(cargo.boxes)
  let disposed = false
  return {
    J,
    restore(target: PhysicsTarget) {
      if (disposed) throw new Error('Physics checkpoint disposed')
      if (target.J !== J || target.clock.step)
        throw new Error('Physics checkpoint layout mismatch')
      state.restore(target.system, target.cargo.boxes)
      restoreRows(target.cargo)
      restoreFlow(target.flow)
      target.clock.step = step
    },
    dispose() {
      if (!disposed) state.dispose()
      disposed = true
    },
  }
}
