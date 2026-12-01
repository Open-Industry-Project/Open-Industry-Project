// A helix conveyor bed's geometry (conveyor.bed 'helix'): a ramp wound round a vertical axis through the part
// origin, as a spiral conveyor's slat bed is. Pure functions of the spec, shared by the bed family
// (conveyorBeds.ts), the collision facets (collisionShapes.ts), the part's drawing and the tests.
//
// The part frame: the axis is local +Y through the origin. The inlet lead-in ends at the back end, the ramp starts
// at (rc, 0, 0) and winds through `turns` turns, `ccw` (seen from above: from +X toward -Z, as the curved conveyor
// sweeps) or clockwise (toward +Z), climbing `height` in all. Angle t runs 0..sweep along the flow. The slope eases
// in from flat over the first EASE radians and out over the last, so a flat lead-in meets the ramp without a kink.
// A straight flat lead continues each end along its tangent (`leadIn` at the inlet, `leadOut` at the outlet); the
// snap ends sit at their tips.

export interface HelixSpec {
  innerRadius: number
  width: number
  turns: number
  /** total rise, inlet surface to outlet surface (m) */
  height: number
  /** true: turns counter-clockwise seen from above (a left-hand turn for the cargo) */
  ccw: boolean
  /** straight flat lead at the inlet (m) */
  leadIn: number
  /** straight flat lead at the outlet (m) */
  leadOut: number
}

/** the angle (rad) over which the slope eases from flat to full at each end: 45 degrees, or a quarter of a short sweep */
export const HELIX_EASE = Math.PI / 4

/** the most a facet of the collider turns through (degrees) */
export const HELIX_SEGMENT_DEG = 7.5

export const helixCentreRadius = (s: HelixSpec): number => s.innerRadius + s.width / 2
export const helixSweep = (s: HelixSpec): number => s.turns * 2 * Math.PI
const handOf = (s: HelixSpec): 1 | -1 => (s.ccw ? 1 : -1)

function easeOf(s: HelixSpec): number {
  return Math.min(HELIX_EASE, helixSweep(s) / 4)
}

/** the full slope dh/dt (m per rad) between the eased ends */
export function helixRiseRate(s: HelixSpec): number {
  const run = helixSweep(s) - easeOf(s)
  return run > 0 ? s.height / run : 0
}

/** surface height above the inlet at angle t along the flow */
export function helixHeightAt(s: HelixSpec, t: number): number {
  const T = helixSweep(s)
  const e = easeOf(s)
  const k = helixRiseRate(s)
  const c = Math.min(Math.max(t, 0), T)
  if (e <= 0) return k * c
  if (c < e) return (k * c * c) / (2 * e)
  if (c > T - e) return k * (T - e - ((T - c) * (T - c)) / (2 * e))
  return k * (c - e / 2)
}

/** dh/dt at angle t (m per rad): 0 at both ends, the full rate between the eases */
export function helixSlopeAt(s: HelixSpec, t: number): number {
  const T = helixSweep(s)
  const e = easeOf(s)
  const k = helixRiseRate(s)
  if (t <= 0 || t >= T) return 0
  if (e <= 0) return k
  if (t < e) return (k * t) / e
  if (t > T - e) return (k * (T - t)) / e
  return k
}

/** the point at angle t and radius r, part-local */
export function helixPoint(s: HelixSpec, t: number, r: number): { x: number; y: number; z: number } {
  return { x: r * Math.cos(t), y: helixHeightAt(s, t), z: -handOf(s) * r * Math.sin(t) }
}

/** the unit flow direction in plan at angle t (horizontal), part-local */
export function helixPlanTangent(s: HelixSpec, t: number): { x: number; z: number } {
  return { x: -Math.sin(t), z: -handOf(s) * Math.cos(t) }
}

/** the unit flow direction on the centreline at angle t, rise included, part-local */
export function helixTangent(s: HelixSpec, t: number): { x: number; y: number; z: number } {
  const rc = helixCentreRadius(s)
  const p = helixPlanTangent(s, t)
  const dy = helixSlopeAt(s, t)
  const n = Math.hypot(rc, dy)
  return { x: (p.x * rc) / n, y: dy / n, z: (p.z * rc) / n }
}

/**
 * The bed's rotation rate (rad/s about local +Y, signed: positive turns from +X toward -Z) for a centreline speed
 * (m/s, negative runs it down). Cargo on a slat bed turns with it while it climbs: a screw motion, whose velocity
 * at every radius is tangent to the ramp. The full-slope stretch runs at exactly `speed`, the eased ends a little
 * under it.
 */
export function helixOmega(s: HelixSpec, speed: number): number {
  return (handOf(s) * speed) / Math.max(Math.hypot(helixCentreRadius(s), helixRiseRate(s)), 1e-3)
}

/** metres risen per radian of signed rotation at angle t: the screw's lead, which times omega is the climb rate */
export function helixScrewRise(s: HelixSpec, t: number): number {
  return handOf(s) * helixSlopeAt(s, t)
}

/** the surface velocity at part-local point (lx, lz) on the ramp at angle t, part-local, while it runs at `speed` */
export function helixSurfaceVelocityLocal(s: HelixSpec, speed: number, lx: number, lz: number, t: number): { x: number; y: number; z: number } {
  const w = helixOmega(s, speed)
  return { x: w * lz, y: w * helixScrewRise(s, t), z: -w * lx }
}

/** the end poses, part-local: each end's tip, its outward plan direction, and its height */
export function helixEnds(s: HelixSpec): { front: { x: number; y: number; z: number; outX: number; outZ: number }; back: { x: number; y: number; z: number; outX: number; outZ: number } } {
  const rc = helixCentreRadius(s)
  const T = helixSweep(s)
  const out = helixPlanTangent(s, T)
  const exit = helixPoint(s, T, rc)
  const inn = helixPlanTangent(s, 0)
  return {
    back: { x: rc - inn.x * s.leadIn, y: 0, z: -inn.z * s.leadIn, outX: -inn.x, outZ: -inn.z },
    front: { x: exit.x + out.x * s.leadOut, y: s.height, z: exit.z + out.z * s.leadOut, outX: out.x, outZ: out.z },
  }
}

/** how many facets the ramp is cut into */
export function helixSegments(s: HelixSpec): number {
  return Math.max(4, Math.ceil((helixSweep(s) * 180) / Math.PI / HELIX_SEGMENT_DEG))
}

/**
 * The ramp angles over a part-local plan point, highest first: every turn's t at the point's bearing, inside the
 * sweep. Empty when the point is off the annulus.
 */
export function helixAnglesAt(s: HelixSpec, lx: number, lz: number): number[] {
  const r = Math.hypot(lx, lz)
  if (r < s.innerRadius - 1e-6 || r > s.innerRadius + s.width + 1e-6) return []
  const T = helixSweep(s)
  let phi = Math.atan2(-handOf(s) * lz, lx)
  if (phi < 0) phi += 2 * Math.PI
  const out: number[] = []
  for (let t = phi; t <= T + 1e-9; t += 2 * Math.PI) out.push(t)
  return out.reverse()
}

/** where a lead's flat surface covers the plan point: the lead it lies on, or null */
export function helixLeadAt(s: HelixSpec, lx: number, lz: number): 'back' | 'front' | null {
  const rc = helixCentreRadius(s)
  const T = helixSweep(s)
  for (const [end, t, sign, lead] of [['back', 0, -1, s.leadIn], ['front', T, 1, s.leadOut]] as const) {
    if (lead <= 0) continue
    const p = helixPoint(s, t, rc)
    const d = helixPlanTangent(s, t)
    const along = ((lx - p.x) * d.x + (lz - p.z) * d.z) * sign
    const across = Math.abs((lx - p.x) * -d.z + (lz - p.z) * d.x)
    if (along >= -1e-6 && along <= lead + 1e-6 && across <= s.width / 2 + 1e-6) return end
  }
  return null
}

/** the minimum vertical clearance between one turn's surface and the underside of the turn above (m), for a deck
 *  `thickness` deep */
export function helixClearance(s: HelixSpec, thickness: number): number {
  if (s.turns <= 1) return Infinity
  return helixRiseRate(s) * 2 * Math.PI - thickness
}
