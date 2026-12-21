import { fromTRS, ident, mul } from '../../core/geometry/affine'
import { collisionProxy, shapeCornersLocal } from '../../core/geometry/collisionShapes'
import { isConveyorLike } from '../../core/parts/partGeometry'
import { partRootQuat } from '../../core/rig/partRoot'
import type { Vec3 } from '../../core/rig/rigPose'
import type { SdkPart } from '../../core/types'
import { CUBE, packedMesh, type Mesh } from './mesh'
import type { Target } from './piece'
import { rustConvexVolume } from './sceneMeshKernel'
import { volumeSurface } from './surface'
import type { Instance, SceneTable } from './table'

interface Shape { mesh: Mesh; local: number[] }

function volume(points: Vec3[]): Shape | null {
  const res = rustConvexVolume(points)
  if (res.kind === 'box') return { mesh: CUBE, local: res.local }
  if (res.kind === 'mesh') return { mesh: packedMesh(res), local: ident() }
  return null
}

/** Keep drop rays on a continuous surface across rollers, belts and pallet openings. */
export class Supports {
  private entries = new Map<string, { slots: Instance<Target>[]; target: Target }>()
  private shapes = new WeakMap<object, Shape[]>()

  constructor(private table: SceneTable<Target>) {}

  has(id: string) { return this.entries.has(id) }

  remove(id: string) {
    const old = this.entries.get(id)
    if (!old) return
    for (const slot of old.slots) this.table.remove(slot)
    this.entries.delete(id)
  }

  sync(part: SdkPart, cargo: boolean, key: object, changed: boolean) {
    if (!cargo && !isConveyorLike(part)) {
      this.remove(part.id)
      return
    }
    let shapes = this.shapes.get(key)
    if (!shapes || (cargo && changed)) {
      shapes = []
      for (const collider of collisionProxy(part)) {
        const piece = volume(shapeCornersLocal(collider).map(p => [p.x, p.y, p.z]))
        if (piece) shapes.push(piece)
      }
      this.shapes.set(key, shapes)
    }
    let entry = this.entries.get(part.id)
    const role = cargo ? 'cargo' : 'deck'
    let existing = true
    if (!entry || entry.target.volume !== role || entry.slots.length !== shapes.length ||
        shapes.some((s, i) => entry!.slots[i]!.batch.mesh !== s.mesh)) {
      this.remove(part.id)
      const target: Target = { partId: part.id, volume: role }
      existing = false
      entry = { target, slots: shapes.map(s => this.table.add(target, s.mesh, volumeSurface, undefined, true, undefined, true)) }
      this.entries.set(part.id, entry)
    }
    const root = fromTRS(part.position, partRootQuat(part))
    for (const [i, shape] of shapes.entries()) {
      const slot = entry.slots[i]!
      if (!existing || !this.table.placeRigid(slot, root, shape.local)) this.table.move(slot, mul(root, shape.local))
    }
  }

  clear() {
    for (const id of this.entries.keys()) this.remove(id)
  }
}
