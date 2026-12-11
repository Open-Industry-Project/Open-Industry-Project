// The flags the engine's step returns when it ran out of room in a contact table (Jolt's EPhysicsUpdateError; the
// forked build's JoltInterface.Step returns them). On such a step the engine drops the contacts that did not fit, so
// cargo can fall through what it rests on. SimWorld.physicsErrors counts them.

/** Jolt's EPhysicsUpdateError bits */
export const PHYSICS_ERROR = {
  /** the manifold cache: contacts between sub-shapes */
  manifoldCacheFull: 1 << 0,
  /** the body pair cache: pairs of bodies that touch */
  bodyPairCacheFull: 1 << 1,
  /** the contact constraints: JoltSettings.mMaxContactConstraints */
  contactConstraintsFull: 1 << 2,
} as const

/** the tables a step's flags say were full, by name */
export function physicsErrorNames(flags: number): string[] {
  return (Object.keys(PHYSICS_ERROR) as (keyof typeof PHYSICS_ERROR)[]).filter((k) => (flags & PHYSICS_ERROR[k]) !== 0)
}
