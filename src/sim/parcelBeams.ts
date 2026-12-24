import { rayAabb } from '../core/beamCast'
import type { CargoDeformation } from '../core/frame'
import { BAG_TRIANGLES, PARCEL_TRIANGLES } from '../core/parcelMesh'
import type { Vec3 } from '../core/rig/rigPose'
import type { CargoRegistry } from './cargoRegistry'

// Two-sided Moller-Trumbore intersections. On a closed, outward-facing shell
// the first crossing is an exit when the emitter is already inside.
function surfaceDistance(p: Float32Array, tri: Uint32Array, o: Vec3, d: Vec3, inBounds: boolean): number {
  const dx = d[0], dy = d[1], dz = d[2]
  let nearest = Infinity, inside = false
  for (let i = 0; i < tri.length; i += 3) {
    const a = 3 * tri[i]!, b = 3 * tri[i + 1]!, c = 3 * tri[i + 2]!
    const x = p[a]!, y = p[a + 1]!, z = p[a + 2]!
    const ex = p[b]! - x, ey = p[b + 1]! - y, ez = p[b + 2]! - z
    const fx = p[c]! - x, fy = p[c + 1]! - y, fz = p[c + 2]! - z
    const px = dy * fz - dz * fy, py = dz * fx - dx * fz, pz = dx * fy - dy * fx
    const det = ex * px + ey * py + ez * pz
    if (Math.abs(det) < 1e-14) continue
    const tx = o[0] - x, ty = o[1] - y, tz = o[2] - z
    const u = (tx * px + ty * py + tz * pz) / det
    if (u < -1e-10 || u > 1 + 1e-10) continue
    const qx = ty * ez - tz * ey, qy = tz * ex - tx * ez, qz = tx * ey - ty * ex
    const v = (dx * qx + dy * qy + dz * qz) / det
    if (v < -1e-10 || u + v > 1 + 1e-10) continue
    const t = (fx * qx + fy * qy + fz * qz) / det
    if (t >= 0 && (t < nearest || (t === nearest && det > 0))) {
      nearest = t
      inside = det < 0
    }
  }
  return inBounds && inside ? 0 : nearest
}

interface Surface {
  row: number
  positions: Float32Array
  triangles: Uint32Array
  center: Vec3
  half: Vec3
}

/** Mesh bounds can extend beyond the original cargo box and its grid cells. */
export class ParcelBeams {
  private readonly surfaces: Surface[] = []
  private readonly offset: Vec3 = [0, 0, 0]
  private readonly rows = new Map<number, number>()
  private revision = -1
  private previous?: readonly CargoDeformation[]
  distance = Infinity

  update(cargo: CargoRegistry): void {
    const frame = cargo.parcels.borrow()
    if (this.revision !== cargo.listRev) {
      this.rows.clear()
      for (let i = 0; i < cargo.boxes.length; i++) {
        const box = cargo.boxes[i]!
        if (box.soft) this.rows.set(box.id, i)
      }
      this.revision = cargo.listRev
    } else if (frame === this.previous) return
    this.previous = frame
    for (let i = 0; i < frame.length; i++) {
      const { id, positions } = frame[i]!
      const s = this.surfaces[i] ??= { row: 0, positions, triangles: PARCEL_TRIANGLES, center: [0, 0, 0], half: [0, 0, 0] }
      s.row = this.rows.get(id)!
      s.positions = positions
      s.triangles = cargo.boxes[s.row]!.bagFill === undefined ? PARCEL_TRIANGLES : BAG_TRIANGLES
      for (let axis = 0; axis < 3; axis++) {
        let lo = Infinity, hi = -Infinity
        for (let j = axis; j < positions.length; j += 3) {
          const v = positions[j]!
          if (v < lo) lo = v
          if (v > hi) hi = v
        }
        s.center[axis] = (lo + hi) / 2
        s.half[axis] = (hi - lo) / 2
      }
    }
    this.surfaces.length = frame.length
  }

  /** A tie keeps the first cargo row, including across a rigid/soft handoff. */
  cast(origin: Vec3, dir: Vec3, range: number, row: number, distance: number): number {
    const o = this.offset
    for (const s of this.surfaces) {
      o[0] = origin[0] - s.center[0]
      o[1] = origin[1] - s.center[1]
      o[2] = origin[2] - s.center[2]
      const near = rayAabb(o, dir, s.half)
      if (near === null || near > range || near > distance) continue
      const t = surfaceDistance(s.positions, s.triangles, origin, dir, near === 0)
      if (t <= range && (t < distance || (t === distance && s.row < row))) {
        distance = t
        row = s.row
      }
    }
    this.distance = distance
    return row
  }
}
