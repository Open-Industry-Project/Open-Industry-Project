// Command buffer shared by ConveyorFacets and engine/contact/src/drive.rs.
// Each slot holds kind, velocity, angular speed, pivot XZ, normal, flow,
// friction and two reserved fields. Axes stay local to the conveyor body.
import type { ConveyorEntry } from '../core/geometry/collisionShapes'

export const FACET_STRIDE = 16

export interface DriveTable {
  values: Float64Array
  writes: Uint8Array
}

/** a facet's body-local axes: the running-surface normal and the flow direction along it */
export interface FacetAxes {
  n: readonly [number, number, number]
  f: readonly [number, number, number]
}

/**
 * The axes of a deck built axis-aligned within its own body - a rig's `conveys` box link, a spur's
 * sheared prism, a scripted flat deck. All three place the body at the part pose and then lay the
 * deck out in part-local space, where cargo rides +Y and runs along +X. Facets assembled into a
 * compound derive theirs per sub-shape instead (runningSurfaceNormal / runningSurfaceFlow).
 */
export const DECK_AXES: readonly FacetAxes[] = [{ n: [0, 1, 0], f: [1, 0, 0] }]

/** do two facets face the same way? Flow sign is ignored: a reversed belt runs the same surface. */
export function axesAgree(a: FacetAxes | null | undefined, b: FacetAxes): boolean {
  if (!a) return false
  const dn = a.n[0] * b.n[0] + a.n[1] * b.n[1] + a.n[2] * b.n[2]
  const df = a.f[0] * b.f[0] + a.f[1] * b.f[1] + a.f[2] * b.f[2]
  return dn >= 0.999 && Math.abs(df) >= 0.999
}

/** first-fit block allocation in the native facet table */
export function allocFacets(free: { base: number; count: number }[], count: number): number | null {
  for (let i = 0; i < free.length; i++) {
    const b = free[i]
    if (!b || b.count < count) continue
    const base = b.base
    b.base += count
    b.count -= count
    if (b.count === 0) free.splice(i, 1)
    return base
  }
  return null
}

/** return a block to the free list (kept sorted; neighbours coalesced) */
export function freeFacets(list: { base: number; count: number }[], base: number, count: number): void {
  let i = 0
  while (i < list.length) {
    const b = list[i]
    if (!b || b.base >= base) break
    i++
  }
  const cur = { base, count }
  list.splice(i, 0, cur)
  const next = list[i + 1]
  if (next && cur.base + cur.count === next.base) {
    cur.count += next.count
    list.splice(i + 1, 1)
  }
  const prev = i > 0 ? list[i - 1] : undefined
  if (prev && prev.base + prev.count === cur.base) {
    prev.count += cur.count
    list.splice(i, 1)
  }
}

/** mirror a body's ConveyorEntry list into its native facet-table block */
export function syncFacetBlock(t: DriveTable | null, entries: readonly ConveyorEntry[], base: number): void {
  if (!t) return
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e) syncFacet(t, e, base + i)
  }
}

/** Linear drives update only these three fields after registration. */
export function writeLinearVelocity({ values: t, writes }: DriveTable, slot: number, x: number, y: number, z: number): void {
  const o = slot * FACET_STRIDE
  if (t[o + 1] === x && t[o + 2] === y && t[o + 3] === z) return
  writes[slot] = 1
  t[o + 1] = x
  t[o + 2] = y
  t[o + 3] = z
}

/** One entry's live values into its slot of the facet table. */
export function syncFacet(table: DriveTable, e: ConveyorEntry, slot: number): void {
  const o = slot * FACET_STRIDE
  const { values: t, writes } = table
  const grip = e.friction ?? 0
  if (t[o + 13] !== grip) {
    t[o + 13] = grip
    writes[slot] = 1
  }
  if (e.kind === 'linear') {
    if (t[o] !== 1) {
      t[o] = 1
      writes[slot] = 1
    }
    writeLinearVelocity(table, slot, e.vx, e.vy, e.vz)
  } else {
    const rise = e.omega * (e.rise ?? 0)
    if (t[o] === 2 && t[o + 4] === e.omega && t[o + 2] === rise && t[o + 5] === e.cx && t[o + 6] === e.cz) return
    writes[slot] = 1
    t[o] = 2
    // The turn supplies horizontal motion. Clear the previous occupant's
    // velocity and use slot 2 for a helical ramp's vertical speed.
    t[o + 1] = 0
    t[o + 2] = rise
    t[o + 3] = 0
    t[o + 4] = e.omega
    t[o + 5] = e.cx
    t[o + 6] = e.cz
  }
}

/**
 * Write a body's body-local facet axes (running-surface normal, flow direction) into its facet
 * block. They are static (the listener rotates them by the body's live orientation), so this runs once at
 * registration rather than per step. A facet with no axes is left zeroed, which the listener
 * reads as "undeclared": conveyed on every contact and flank-protected on none.
 */
export function writeFacetAxes(t: Float64Array | null, count: number, axes: readonly (FacetAxes | null)[] | undefined, base: number): void {
  if (!t) return
  for (let i = 0; i < count; i++) {
    const a = axes?.[i]
    const o = (base + i) * FACET_STRIDE
    t[o + 7] = a ? a.n[0] : 0
    t[o + 8] = a ? a.n[1] : 0
    t[o + 9] = a ? a.n[2] : 0
    t[o + 10] = a ? a.f[0] : 0
    t[o + 11] = a ? a.f[1] : 0
    t[o + 12] = a ? a.f[2] : 0
  }
}
