import type { Mesh } from './mesh'
import {
  rustRollerFinish,
  rustRollersAllocate,
  rustRollersAngle,
  rustRollersDrive,
  rustRollersFlush,
  rustRollersGet,
  rustRollersNew,
  rustRollersRelease,
  rustRollersReset,
  rustRollersRevision,
  rustRollersSetTime,
  rustRollersSnapshot,
} from './sceneMeshKernel'

const finished = new WeakMap<Mesh, Mesh>()

/** The bearing seat, seal and rim share a lathe and draw. Bake shadow
 * into the recessed faces while the grain keeps turning around local Z. */
export function rollerFinish(source: Mesh): Mesh {
  const known = finished.get(source)
  if (known) return known
  const vertices = rustRollerFinish(source.vertices, source.min[2], source.max[2])
  const result = vertices ? { ...source, vertices } : source
  finished.set(source, result)
  return result
}

/** Each powered bank shares one angle, including all copies of its roller mesh.
 * Backed by Rust `oip-scene-mesh` phase tables and IEEE binary16 packing. */
export class RollerPhases {
  private readonly id = rustRollersNew()

  /** A native draw can reuse the last angles and rates until a drive changes. */
  get revision() { return rustRollersRevision(this.id) }
  snapshot(): Float64Array { return rustRollersSnapshot(this.id) }
  allocate() { return rustRollersAllocate(this.id) }
  release(row: number) { rustRollersRelease(this.id, row) }
  drive(row: number, speed: number, offset?: number) { rustRollersDrive(this.id, row, speed, offset) }
  reset(row: number) { rustRollersReset(this.id, row) }
  setTime(seconds: number) { rustRollersSetTime(this.id, seconds) }
  angle(row: number) { return rustRollersAngle(this.id, row) }
  get(row: number) { return rustRollersGet(this.id, row) }
  flush(port: { rollers(words: Uint32Array): void }, rebuild: boolean) {
    const words = rustRollersFlush(this.id, rebuild)
    if (words) port.rollers(words)
  }
}
