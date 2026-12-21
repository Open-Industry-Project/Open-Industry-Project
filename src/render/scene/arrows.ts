import { conveyorSpeedOf } from '../../core/conveyor/conveyorDirection'
import { minus } from '../../core/geometry/affine'
import type { Vec3 } from '../../core/rig/rigPose'
import { toWorldXZ } from '../../core/parts/partGeometry'
import type { Factory } from './factory'
import { arrowPoints, HEAD_HEIGHT, HEAD_RADIUS, SHAFT_RADIUS } from './flowPath'
import { cylinder } from './mesh'
import type { Target } from './piece'
import { rustArrowAlong } from './sceneMeshKernel'
import { BLEND, finish, FRONT, INDICATOR, UNLIT } from './surface'
import type { Instance, SceneTable } from './table'

const shaft = cylinder(10, 1, 1)
const head = cylinder(14, 0, 1)
const surface = finish(0x00e64d, FRONT | UNLIT | INDICATOR | BLEND, 0.9)
const target = { overlay: true }

function along(a: Vec3, b: Vec3, cone: boolean) {
  return rustArrowAlong(a, b, cone, SHAFT_RADIUS, HEAD_RADIUS, HEAD_HEIGHT)
}

export class Arrows {
  private slots = new Map<string, Instance<Target>[]>()
  private shown = false
  constructor(private factory: Factory, private table: SceneTable<Target>) {}

  show(on: boolean) {
    if (this.shown === on) return
    this.shown = on
    if (on) this.sync(this.factory.parts.keys())
    else this.sync(this.slots.keys())
  }

  sync(ids: Iterable<string>) {
    if (!this.shown && !this.factory.staging && !this.slots.size) return
    for (const id of ids) {
      const rows = this.slots.get(id) ?? []
      let count = 0
      const p = this.factory.parts.get(id)
      if ((this.shown || id === this.factory.staging) && p && !this.factory.hidden.has(id)) {
        const points = arrowPoints(p)
        if (points && points.length >= 2) {
          if (conveyorSpeedOf(p) < 0) points.reverse()
          const world = points.map(([x, y, z]): Vec3 => {
            const v = toWorldXZ(p, x, z)
            return [v.x, y + p.position[1], v.z]
          })
          for (let i = 1; i <= world.length; i++) {
            const cone = i === world.length
            const j = cone ? i - 1 : i
            const a = world[j - 1]!, b = world[j]!
            if (Math.hypot(...minus(b, a)) < 1e-5) continue
            const geo = cone ? head : shaft
            const matrix = along(a, b, cone)
            const old = rows[count]
            if (old && old.batch.mesh === geo) this.table.move(old, matrix)
            else {
              if (old) this.table.remove(old)
              rows[count] = this.table.add(target, geo, surface, matrix)
            }
            count++
          }
        }
      }
      while (rows.length > count) this.table.remove(rows.pop()!)
      if (count) this.slots.set(id, rows)
      else this.slots.delete(id)
    }
  }
}
