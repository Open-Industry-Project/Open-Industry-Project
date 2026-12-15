import type Jolt from 'jolt-physics'
import { FACET_CAPACITY } from './conveyorContacts'
import type { ConveyorFacets } from './conveyorFacets'
import type { BehaviorRecord } from './worldTypes'

/** Jolt and the conveyor listener allocate fixed tables before the first body.
 * The factory line uses 42 bodies per 20 installed parts plus one per box.
 * Reserve some space for edits and spawns, bounded even for a huge input scene.
 * These are allocation estimates. A compound machine can still exhaust a table. */
export function physicsCapacity(parts: number, defaults: Pick<Jolt.JoltSettings, 'mMaxBodies' | 'mMaxContactConstraints'>) {
  return {
    bodies: Math.max(defaults.mMaxBodies, Math.min(61440, Math.ceil(parts * 2.5))),
    contacts: Math.max(defaults.mMaxContactConstraints, Math.min(32768, parts)),
    facets: Math.max(FACET_CAPACITY, Math.min(16384, parts)),
  }
}

/** The solver reads the native surface table during contact handling. */
export class PhysicsStep {
  readonly errors = { steps: 0, flags: 0 }

  constructor(
    private readonly joltInterface: Pick<Jolt.JoltInterface, 'Step'>,
    private readonly facets: Pick<ConveyorFacets, 'syncPart' | 'keepConveyedAwake'>,
  ) {}

  syncSurfaces(called: readonly BehaviorRecord[]): void {
    for (const part of called) this.facets.syncPart(part)
  }

  solve(dt: number): void {
    const errors = this.joltInterface.Step(dt, 1) as number | undefined
    if (errors) {
      this.errors.steps++
      this.errors.flags |= errors
    }
    this.facets.keepConveyedAwake()
  }
}
