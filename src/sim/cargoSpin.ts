// ctx.spin: turning a piece seated in an assembly about its slot's vertical axis (a gear on its stud, a wheel on its
// axle). A seated piece rides in its base's load as one rigid body, each piece at a fixed place in the load's frame
// (LiveBox.local, cargoRegistry.ts reassemble). A spin sets that place to the piece's seated pose turned by the angle
// about the slot's +y, so the frame rows (cargoLoads.ts composeUnitRows) and the view show the piece turned.
//
// The load's collider is left as it was built: the piece collides as it stood when it was seated. For a round piece
// on its axis (a gear's tip circle, a wheel) that is the same space. A piece whose outline is not round about the axis
// keeps colliding as seated. Only a joined piece can turn: a piece placed on a loose assembly has a body of its own.

import { composePose } from '../core/cargoAssembly'
import type { Pose } from '../core/cargoAssembly'
import type { WrapBody } from '../core/cargoWrap'
import { getPackage } from '../core/parts/partRegistry'
import { rowsInZone } from './cargoLoads'
import type { ZoneBox } from './cargoSensing'
import type { LiveBox } from './worldTypes'

/** where a piece sat when it was first turned, and in which slot of which base */
interface Rest {
  seatOn: number
  seat: string
  pose: Pose
}

export class CargoSpins {
  /** the seated pose of each piece that has been turned. A piece seated again in another slot takes a new one. */
  private readonly rests = new WeakMap<LiveBox, Rest>()

  /**
   * Turn the piece in slot `slot` of the first assembly base in zone `z` that has that slot filled to `angle` (rad)
   * about the slot's +y, from its seated pose. Returns the angle it now stands at, or null when no such piece is
   * there.
   */
  spin(z: ZoneBox, slot: string, angle: number, boxes: readonly LiveBox[], bodies: readonly WrapBody[]): number | null {
    for (const i of rowsInZone(z, bodies as WrapBody[])) {
      const base = boxes[i]
      const unit = base?.unit
      if (!base || !unit) continue
      const decl = getPackage(base.product)?.assembly
      if (!decl?.slots.some((s) => s.name === slot)) continue
      const piece = unit.members.find((m) => m.seatOn === base.id && m.seat === slot && m.local)
      if (!piece?.local) continue
      let rest = this.rests.get(piece)
      if (!rest || rest.seatOn !== base.id || rest.seat !== slot) {
        // the first turn: where it stands now is its seated pose
        rest = { seatOn: base.id, seat: slot, pose: { p: [...piece.local.p], q: [...piece.local.q] } }
        this.rests.set(piece, rest)
      }
      const h = angle / 2
      piece.local = composePose(rest.pose, { p: [0, 0, 0], q: [0, Math.sin(h), 0, Math.cos(h)] })
      return angle
    }
    return null
  }
}
