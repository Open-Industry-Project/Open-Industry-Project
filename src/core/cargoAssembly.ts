// A product assembled from cargo (partPackage.ts AssemblyDecl): where each component's slot is on a base, and
// whether a loose piece has reached it. Pure, so the sim (CargoFlow.snapAssemblies) and anything that draws or
// checks a slot measure it the same way.
//
// The test is between two world-axis boxes: the slot's (the piece's bounding box at its assembled pose, grown by
// the slot's tolerance) and the piece's own where it is now. A piece that is turned has a larger box, so it is
// caught a little sooner than one that is square to the world; the snap then puts it exactly in place either way.

import { ASSEMBLED_MARK, ASSEMBLY_TOLERANCE, OCCUPIED_MARK } from './parts/partPackage'
import type { AssemblyDecl, AssemblySlot } from './parts/partPackage'
import { geometry, quatAt, vecAt } from './cargoGeometry'
import type { Quat, Vec3 } from './rig/rigPose'

/** a world-axis box */
export interface Aabb {
  min: Vec3
  max: Vec3
}

/** a pose: centre and orientation */
export interface Pose {
  p: Vec3
  q: Quat
}

const IDENTITY: Quat = [0, 0, 0, 1]

/** the world-axis box around a body of half extents `half` at `pos`, turned by `quat`, grown by `grow` each side */
export function bodyAabb(pos: Vec3, quat: Quat, half: Vec3, grow = 0): Aabb {
  const d = geometry.data(10)
  d.set(pos)
  d.set(quat, 3)
  d.set(half, 7)
  geometry.wasm.bounds(grow)
  return { min: vecAt(d), max: vecAt(d, 3) }
}

/** whether two boxes share any volume (touching faces do not count) */
export function aabbOverlap(a: Aabb, b: Aabb): boolean {
  const d = geometry.data(12)
  d.set(a.min)
  d.set(a.max, 3)
  d.set(b.min, 6)
  d.set(b.max, 9)
  return !!geometry.wasm.overlaps()
}

/** a slot's pose in its base's frame */
export function slotLocal(slot: AssemblySlot): Pose {
  return { p: [slot.at[0], slot.at[1], slot.at[2]], q: slot.quat ? [slot.quat[0], slot.quat[1], slot.quat[2], slot.quat[3]] : IDENTITY }
}

/** where a slot's piece sits in the world, for a base at `basePos` / `baseQuat` */
export function slotWorld(basePos: Vec3, baseQuat: Quat, slot: AssemblySlot): Pose {
  return composePose({ p: basePos, q: baseQuat }, slotLocal(slot))
}

/** the box a piece of half extents `half` must overlap to be taken into `slot` on a base at this pose */
export function slotTarget(basePos: Vec3, baseQuat: Quat, slot: AssemblySlot, half: Vec3): Aabb {
  const w = slotWorld(basePos, baseQuat, slot)
  return bodyAabb(w.p, w.q, half, slot.tolerance ?? ASSEMBLY_TOLERANCE)
}

/**
 * `slot` turned to the way round of it nearest a piece turned `quat`, for a base turned `baseQuat`. A slot with a
 * `symmetry` takes a piece turned by any multiple of it about the slot's own up axis as the same fit, so the piece is
 * judged against, and seated at, the nearest of those turns. A slot without one is returned as it is.
 */
export function slotFacing(baseQuat: Quat, slot: AssemblySlot, quat: Quat): AssemblySlot {
  if (slot.symmetry === undefined) return slot
  const d = geometry.data(12)
  d.set(baseQuat)
  d.set(slot.quat ?? IDENTITY, 4)
  d.set(quat, 8)
  return geometry.wasm.slot_facing(slot.symmetry) ? { ...slot, quat: quatAt(d) } : slot
}

/** the angle between two orientations, degrees (0 to 180) */
export function turnBetween(a: Quat, b: Quat): number {
  const d = geometry.data(8)
  d.set(a)
  d.set(b, 4)
  return geometry.wasm.turn_between()
}

/**
 * Whether a piece of half extents `half` at `pos` / `quat` has reached `slot` on a base at `basePos` / `baseQuat`:
 * its box overlaps the slot's, and it is within the slot's `reach` and `maxTurn` where the slot sets them. Pass the
 * slot as {@link slotFacing} turns it, so a slot with a `symmetry` is judged the way round the piece comes.
 */
export function reachesSlot(basePos: Vec3, baseQuat: Quat, slot: AssemblySlot, pos: Vec3, quat: Quat, half: Vec3): boolean {
  const d = geometry.data(24)
  d.set(basePos)
  d.set(baseQuat, 3)
  d.set(slot.at, 7)
  d.set(slot.quat ?? IDENTITY, 10)
  d.set(pos, 14)
  d.set(quat, 17)
  d.set(half, 21)
  return !!geometry.wasm.reaches_slot(slot.tolerance ?? ASSEMBLY_TOLERANCE, slot.reach ?? Infinity, slot.maxTurn ?? Infinity)
}

/** pose `b`, given in the frame of pose `a`, in the frame `a` is given in */
export function composePose(a: Pose, b: Pose): Pose {
  return transform(a, b, false)
}

/** pose `b` as seen from pose `a`, both given in one frame */
export function relativePose(a: Pose, b: Pose): Pose {
  return transform(a, b, true)
}

function transform(a: Pose, b: Pose, relative: boolean): Pose {
  const d = geometry.data(14)
  d.set(a.p)
  d.set(a.q, 3)
  d.set(b.p, 7)
  d.set(b.q, 10)
  geometry.wasm.pose_compose(relative)
  return { p: vecAt(d), q: quatAt(d, 3) }
}

/** where the one body a finished product becomes sits, in the base's frame (AssemblyDecl.becomes) */
export function becomesLocal(decl: AssemblyDecl): Pose {
  const b = decl.becomes
  return { p: b?.at ? [b.at[0], b.at[1], b.at[2]] : [0, 0, 0], q: b?.quat ? [b.quat[0], b.quat[1], b.quat[2], b.quat[3]] : IDENTITY }
}

/** whether every component slot of an assembly is filled (hold slots are a fixture's, and do not count) */
export function isAssembled(decl: AssemblyDecl, filled: ReadonlySet<string>): boolean {
  return !!(inspectSlots(decl, filled).flags & 2)
}

/** the marks an assembly keeps on its base, for these filled slots: each slot's name, `assembled` and the product's
 *  name once its components are all on, `occupied` while a hold slot is filled */
export function assemblyMarks(decl: AssemblyDecl, filled: ReadonlySet<string>): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  const { d, flags } = inspectSlots(decl, filled)
  decl.slots.forEach((slot, i) => { out[slot.name] = !!(d[i]! & 1) })
  if (flags & 4) out[OCCUPIED_MARK] = !!(flags & 8)
  if (flags & 1) {
    const done = !!(flags & 2)
    out[ASSEMBLED_MARK] = done
    if (decl.product) out[decl.product] = done
  }
  return out
}

/** the slots that can take a piece now: not filled, and every slot they come after is */
export function openSlots(decl: AssemblyDecl, filled: ReadonlySet<string>): AssemblySlot[] {
  const { d } = inspectSlots(decl, filled)
  return decl.slots.filter((_, i) => !!(d[i]! & 4))
}

// One status word per slot, followed by the indices of its prerequisites.
function inspectSlots({ slots }: AssemblyDecl, filled: ReadonlySet<string>) {
  let at = slots.length
  const d = geometry.data(at + slots.reduce((n, slot) => n + (slot.after?.length ?? 0), 0))
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!
    d[i] = +filled.has(slot.name) + (slot.hold ? 2 : 0) + 4 * (slot.after?.length ?? 0)
    if (slot.after) for (const name of slot.after) {
      const index = slots.findIndex((s) => s.name === name)
      d[at++] = index < 0 ? slots.length : index
    }
  }
  return { d, flags: geometry.wasm.slots(slots.length) }
}
