// The collision solids of a helix conveyor bed (conveyor.bed 'helix', core/conveyor/helixPath.ts), part-local.
//
// The ramp is cut into wedges between radial lines, each a convex hull of its eight corners. Neighbouring wedges
// share the corners of the line between them, so the engine's internal edge removal drops the contact a carton's
// edge makes with that line, as it does for the curved conveyor's wedges (collisionShapes.ts sdkCurvedDeckSubs).
// A wedge's top is two triangles, since its two radial lines stand at different heights. On the shipped spiral's
// default ramp (11.7 degrees at the centre line) the fold stands about 4 mm off the true ramp at a 7.5 degree
// wedge's far corner. A carton rides it within 4 mm of its own seat, and halving the wedge left that unchanged
// (src/sim/spiralRide.test.ts), so the wedges stay this size: each takes a facet slot of the table's 4096.
//
// Every facet carries an arc entry about the part origin: the behavior's setArcSurfaceVelocity turns cargo with the
// bed, and the facet's `rise` adds the climb, so the surface moves along the ramp at every radius.

import { CONVEYOR_BODY_THICKNESS, FRAME_WALL_THICKNESS, GUARD_COLLISION_THICKNESS } from '../types'
import { helixEnds, helixHeightAt, helixOmega, helixPlanTangent, helixScrewRise, helixSegments, helixSweep, type HelixSpec } from '../conveyor/helixPath'
import type { ConveyorSubShape, Vec3 } from './collisionShapes'
import { rotateXZ } from '../transforms'

/** a yaw quaternion whose local +X points along the plan direction (dx, dz) */
function yawAlong(dx: number, dz: number): { qy: number; qw: number } {
  const th = Math.atan2(-dz, dx)
  return { qy: Math.sin(th / 2), qw: Math.cos(th / 2) }
}

/** a hull between two radial lines at angles t0 and t1, from radius r0 to r1, `up` above and `down` below the ramp */
function wedge(s: HelixSpec, t0: number, t1: number, r0: number, r1: number, up: number, down: number): Vec3[] {
  const hand = s.ccw ? 1 : -1
  const out: Vec3[] = []
  for (const t of [t0, t1]) {
    const c = Math.cos(t)
    const sn = Math.sin(t)
    const y = helixHeightAt(s, t)
    for (const r of [r0, r1]) {
      out.push({ x: r * c, y: y + up, z: -hand * r * sn })
      out.push({ x: r * c, y: y - down, z: -hand * r * sn })
    }
  }
  return out
}

/**
 * The ramp's conveying facets plus the flat lead-in and lead-out slabs. `speed` seeds omega; `worldX` / `worldZ` are
 * the part origin, the centre the arc entries turn about, and `rotationY` its yaw, which turns the leads' carry.
 */
export function helixDeckSubs(s: HelixSpec, speed: number, worldX: number, worldZ: number, rotationY = 0): ConveyorSubShape[] {
  const segs = helixSegments(s)
  const T = helixSweep(s)
  const dt = T / segs
  const omega = helixOmega(s, speed)
  const ri = s.innerRadius
  const ro = s.innerRadius + s.width
  const subs: ConveyorSubShape[] = []
  for (let i = 0; i < segs; i++) {
    const t0 = i * dt
    const t1 = (i + 1) * dt
    const tm = (t0 + t1) / 2
    const d = helixPlanTangent(s, tm)
    subs.push({
      hull: wedge(s, t0, t1, ri, ro, 0, CONVEYOR_BODY_THICKNESS),
      lx: 0, ly: 0, lz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
      entry: { kind: 'arc', cx: worldX, cz: worldZ, omega, rise: helixScrewRise(s, tm) },
      flow: { x: d.x, y: 0, z: d.z },
    })
  }
  {
    // the flat leads carry straight along themselves at the centreline's speed. A lead driven by the turn would push
    // its cargo off at the angle its radius makes with the lead: 45 degrees at the tip of a 0.8 m lead, into the
    // guard, where the cartons stalled. The behavior commands only the turn, so each lead's entry carries its velocity
    // per unit of omega (`perOmega`), which the host scales by the commanded omega.
    const e = helixEnds(s)
    const perOmega = 1 / helixOmega(s, 1) // centreline m/s per rad/s, signed with the hand
    for (const [end, y, lead, flow] of [[e.back, 0, s.leadIn, -1], [e.front, s.height, s.leadOut, 1]] as const) {
      if (lead <= 0) continue
      const w = rotateXZ(flow * end.outX * perOmega, flow * end.outZ * perOmega, rotationY)
      // the slab runs from the ramp's end out to the snap end, along the end's outward direction
      const q = yawAlong(end.outX, end.outZ)
      subs.push({
        box: { hx: lead / 2, hy: CONVEYOR_BODY_THICKNESS / 2, hz: s.width / 2 },
        lx: end.x - (end.outX * lead) / 2, ly: y - CONVEYOR_BODY_THICKNESS / 2, lz: end.z - (end.outZ * lead) / 2,
        qx: 0, qy: q.qy, qz: 0, qw: q.qw,
        entry: { kind: 'linear', vx: omega * w.x, vy: 0, vz: omega * w.z, perOmega: { x: w.x, z: w.z } },
      })
    }
  }
  return subs
}

/**
 * The side guards' walls, inner and outer, wound with the ramp and continued along the leads: plain collision, no
 * entry. Their faces stand FRAME_WALL_THICKNESS outside the bed edge, as a straight conveyor's do, and reach
 * `guardHeight` above the surface.
 */
export function helixGuardSubs(s: HelixSpec, guardHeight: number): ConveyorSubShape[] {
  const segs = helixSegments(s)
  const dt = helixSweep(s) / segs
  const th = GUARD_COLLISION_THICKNESS
  const inner = s.innerRadius - FRAME_WALL_THICKNESS
  const outer = s.innerRadius + s.width + FRAME_WALL_THICKNESS
  // the outer wall's chords cut inside the arc by their sagitta: placed out by it, so they never narrow the bed
  const sag = outer * (1 - Math.cos(dt / 2))
  const subs: ConveyorSubShape[] = []
  const id = { lx: 0, ly: 0, lz: 0, qx: 0, qy: 0, qz: 0, qw: 1, entry: null }
  for (let i = 0; i < segs; i++) {
    const t0 = i * dt
    const t1 = (i + 1) * dt
    if (inner - th > 0.01) subs.push({ hull: wedge(s, t0, t1, inner - th, inner, guardHeight, 0.02), ...id })
    subs.push({ hull: wedge(s, t0, t1, outer + sag, outer + sag + th, guardHeight, 0.02), ...id })
  }
  {
    const e = helixEnds(s)
    for (const [end, y, lead] of [[e.back, 0, s.leadIn], [e.front, s.height, s.leadOut]] as const) {
      if (lead <= 0) continue
      const q = yawAlong(end.outX, end.outZ)
      // across the lead: the plan normal to its outward direction
      const nx = -end.outZ
      const nz = end.outX
      for (const side of [-1, 1]) {
        const off = side * (s.width / 2 + FRAME_WALL_THICKNESS + th / 2)
        subs.push({
          box: { hx: lead / 2, hy: (guardHeight + 0.02) / 2, hz: th / 2 },
          lx: end.x - (end.outX * lead) / 2 + nx * off, ly: y + (guardHeight - 0.02) / 2, lz: end.z - (end.outZ * lead) / 2 + nz * off,
          qx: 0, qy: q.qy, qz: 0, qw: q.qw,
          entry: null,
        })
      }
    }
  }
  return subs
}
