/** The three capacity flags are retained for historical diagnostic packets. */
export const PHYSICS_ERROR = {
  nonFiniteBody: 1 << 3,
  nonFiniteCollider: 1 << 4,
  nonFiniteParcel: 1 << 5,
  /** the manifold cache: contacts between sub-shapes */
  manifoldCacheFull: 1 << 0,
  /** the body pair cache: pairs of bodies that touch */
  bodyPairCacheFull: 1 << 1,
  contactConstraintsFull: 1 << 2,
} as const

/** Diagnostics reported by a simulation step. */
export function physicsErrorNames(flags: number): string[] {
  return (Object.keys(PHYSICS_ERROR) as (keyof typeof PHYSICS_ERROR)[]).filter((k) => (flags & PHYSICS_ERROR[k]) !== 0)
}
