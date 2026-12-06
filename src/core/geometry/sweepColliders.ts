import { CONVEYOR_BODY_THICKNESS } from '../types'
import type { SweepPose, SweepRowFrame } from '../conveyor/sweepPath'
import { sweepPoseAt, sweepRowDrive } from '../conveyor/sweepPath'
import type { ConveyorEntry, ConveyorSubShape, Vec3 } from './collisionShapes'
import { MAX_SEGMENT_DEG } from './collisionShapes'

const DEG = Math.PI / 180

/** how coarsely to step a curve. The physics deck takes the default; the editor proxy takes a coarser one. */
export interface SweepDeckOptions {
  /** slab thickness below the running surface (m) */
  thickness?: number
  /** longest turn one wedge may span (deg) */
  maxSegmentDeg?: number
}

/** one cross-section of the deck: the centreline pose plus the plan points of its two edges */
interface Station {
  s: number
  pose: SweepPose
  ix: number
  iz: number
  ox: number
  oz: number
}

/**
 * The collision facets of a swept conveying deck (src/core/conveyor/sweepPath.ts), part-local.
 *
 * Each facet is a wedge between two cross-sections, so neighbouring wedges share the four corners of the
 * section between them, and so do neighbouring rows. The engine drops the contact a carton's edge makes with an
 * edge inside one body only where the two faces share that edge's corners (enhanced internal edge removal); laid
 * out as boxes along the chords instead, the facets of a curve shared none and a carton hopped up to 1.0 mm and
 * dipped up to 1.7 mm at each (sdkCurvedDeckSubs records the measurement).
 *
 * A row's whole length drives from one entry, because every point at the same offset from the centreline moves
 * the same way wherever it is on the row: a turn of constant radius and constant pitch is one screw about one
 * axis. So a spiral of any number of turns holds one facet slot, not one per wedge.
 *
 * `worldX` / `worldZ` / `rotationY` place the part, because an arc facet's centre of turn is read in world space
 * by the contact listener. A conveying deck is a static body, so the centre is worked out once here rather than
 * each tick.
 */
export function sweepDeckSubs(
  frames: readonly SweepRowFrame[],
  width: number,
  speed: number,
  worldX: number,
  worldZ: number,
  rotationY: number,
  opts: SweepDeckOptions = {},
): ConveyorSubShape[] {
  if (frames.length === 0 || width <= 0) return []
  const th = opts.thickness ?? CONVEYOR_BODY_THICKNESS
  const segRad = Math.max(opts.maxSegmentDeg ?? MAX_SEGMENT_DEG, 1) * DEG
  const hw = width / 2
  const cosY = Math.cos(rotationY)
  const sinY = Math.sin(rotationY)

  const stationAt = (s: number): Station => {
    const pose = sweepPoseAt(frames, s)!
    // the section runs across the travel, level: (-sin h, -cos h) is the inside of a turn
    const mx = -Math.sin(pose.heading)
    const mz = -Math.cos(pose.heading)
    return { s, pose, ix: pose.x + mx * hw, iz: pose.z + mz * hw, ox: pose.x - mx * hw, oz: pose.z - mz * hw }
  }

  const stations: Station[] = [stationAt(0)]
  const wedges: { row: number; a: number; b: number }[] = []
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    const length = Math.max(f.row.length, 1e-6)
    const steps = f.turn === 0 ? 1 : Math.max(1, Math.ceil(Math.abs(f.turn) / segRad))
    let a = stations.length - 1
    for (let k = 1; k <= steps; k++) {
      stations.push(stationAt(f.s0 + (length * k) / steps))
      const b = stations.length - 1
      wedges.push({ row: i, a, b })
      a = b
    }
  }

  // one entry per row, shared by its wedges: the same object the facet sync and the contact listener read
  const entries = frames.map((f) => {
    const unit = sweepRowDrive(f, 1)
    if (f.turn === 0) {
      return {
        kind: 'linear',
        vx: unit.vx * speed,
        vy: unit.vy * speed,
        vz: unit.vz * speed,
        dir: { x: unit.vx, y: unit.vy, z: unit.vz },
      } satisfies ConveyorEntry
    }
    // the centre of turn in world space, where the listener reads it
    const cx = worldX + f.cx * cosY + f.cz * sinY
    const cz = worldZ - f.cx * sinY + f.cz * cosY
    return {
      kind: 'arc',
      cx,
      cz,
      omega: unit.omega * speed,
      rise: f.risePerRad,
      omegaPerSpeed: unit.omega,
    } satisfies ConveyorEntry
  })

  const subs: ConveyorSubShape[] = []
  for (const w of wedges) {
    const s0 = stations[w.a]!
    const s1 = stations[w.b]!
    const hull: Vec3[] = []
    for (const st of [s0, s1]) {
      for (const p of [
        { x: st.ix, z: st.iz },
        { x: st.ox, z: st.oz },
      ]) {
        hull.push({ x: p.x, y: st.pose.y, z: p.z })
        hull.push({ x: p.x, y: st.pose.y - th, z: p.z })
      }
    }
    const mid = sweepPoseAt(frames, (s0.s + s1.s) / 2)!
    subs.push({
      hull,
      lx: 0,
      ly: 0,
      lz: 0,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      entry: entries[w.row]!,
      flow: sweepFlow(mid),
      normal: sweepNormal(mid),
    })
  }
  return subs
}

/** the unit travel direction on the surface at `pose`, part-local, climbing with the row */
export function sweepFlow(pose: SweepPose): Vec3 {
  const k = 1 / Math.hypot(1, pose.grade)
  return { x: Math.cos(pose.heading) * k, y: pose.grade * k, z: -Math.sin(pose.heading) * k }
}

/**
 * The unit surface normal at `pose`, part-local. A wedge is a hull under an identity pose, so its pose says
 * nothing of its slope: read as world up, a facet of a deck that climbs is up to its grade out, and the
 * seam-edge gate takes the support a carton has from a contact leaning off the surface (runningSurfaceNormal).
 */
export function sweepNormal(pose: SweepPose): Vec3 {
  const k = 1 / Math.hypot(1, pose.grade)
  return { x: -pose.grade * Math.cos(pose.heading) * k, y: k, z: pose.grade * Math.sin(pose.heading) * k }
}
