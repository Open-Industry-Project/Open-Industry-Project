import { CONVEYOR_BODY_THICKNESS, MAX_SEGMENT_DEG } from '../types'
import type { SweepRowFrame } from '../conveyor/sweepPath'
import { sweepFlow, sweepNormal, sweepPoseAt, sweepRowDrive, sweepStations } from '../conveyor/sweepPath'
import type { ConveyorEntry, ConveyorSubShape, Vec3 } from './collisionShapes'

const DEG = Math.PI / 180

/** how coarsely to step a curve. The physics deck takes the default; the editor proxy takes a coarser one. */
export interface SweepDeckOptions {
  /** slab thickness below the running surface (m) */
  thickness?: number
  /** longest turn one wedge may span (deg) */
  maxSegmentDeg?: number
}

/** one cross-section of the deck: the centreline pose plus the plan points of its two edges */
interface Section {
  s: number
  y: number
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
 * `worldX` / `worldZ` / `rotationY` place the part, because the contact listener reads an arc facet's centre of
 * turn and a linear facet's velocity in world space. A conveying deck is a static body, so both are worked out
 * once here rather than each tick.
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

  const sectionAt = (s: number): Section => {
    const pose = sweepPoseAt(frames, s)!
    // the section runs across the travel, level: (-sin h, -cos h) is the inside of a turn
    const mx = -Math.sin(pose.heading)
    const mz = -Math.cos(pose.heading)
    return { s, y: pose.y, ix: pose.x + mx * hw, iz: pose.z + mz * hw, ox: pose.x - mx * hw, oz: pose.z - mz * hw }
  }
  const stations = sweepStations(frames, segRad)
  const sections = stations.map((st) => sectionAt(st.s))

  // one entry per row, shared by its wedges: the same object the facet sync and the contact listener read
  const entries = frames.map((f) => {
    const unit = sweepRowDrive(f, 1)
    if (f.turn === 0) {
      // the row's direction in world space, where the listener reads a surface velocity
      const dir = { x: unit.vx * cosY + unit.vz * sinY, y: unit.vy, z: -unit.vx * sinY + unit.vz * cosY }
      return { kind: 'linear', vx: dir.x * speed, vy: dir.y * speed, vz: dir.z * speed, dir } satisfies ConveyorEntry
    }
    // the centre of turn in world space too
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
  for (let i = 1; i < sections.length; i++) {
    const a = sections[i - 1]!
    const b = sections[i]!
    const hull: Vec3[] = []
    for (const st of [a, b]) {
      for (const p of [
        { x: st.ix, z: st.iz },
        { x: st.ox, z: st.oz },
      ]) {
        hull.push({ x: p.x, y: st.y, z: p.z })
        hull.push({ x: p.x, y: st.y - th, z: p.z })
      }
    }
    const mid = sweepPoseAt(frames, (a.s + b.s) / 2)!
    subs.push({
      hull,
      lx: 0,
      ly: 0,
      lz: 0,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      entry: entries[stations[i]!.row]!,
      flow: sweepFlow(mid),
      normal: sweepNormal(mid),
    })
  }
  return subs
}
