// Load cells (a rig link's `loadCell`, read by ctx.weight): the weight resting on a platform, measured from the physics
// each tick. A real load cell reads the force through the platform; here that force is Newton's law on what rests on
// it. A body pushes down with m (g + a), where `a` is its vertical acceleration over the last step, and a stack pushes
// down through the body it stands on. That is the solver's own contact impulse over the step, so a case landing or a
// lift starting reads high for a moment, as on a real scale.
//
// A stack whose base rests on the platform alone counts in full, wherever its weight sits, as a load cantilevered past
// the edge does on a real scale. A base that also rests on something else (a case crossing the seam onto a weigh belt,
// a pallet bridging two scales) shares its stack's weight between the two by the lever rule: the stack's centre of
// gravity, between where it bears on the platform and where it bears on the other support. That is the statics of a
// rigid body on two supports, so the reading ramps up as a case comes on.
//
// A sleeping stack retains its share until one of its bodies wakes.
// Moving products use the current support contacts from the Rust world.
import type { Body, RigidWorld } from './rigidWorld'
import { CargoGeometry } from '../core/cargoGeometry'
import type { Vec3 } from '../core/rig/rigPose'
import type { BodyHolds } from './bodyHolds'
import type { CargoRegistry } from './cargoRegistry'
import { GRID_MIN_ROWS } from './cargoRegistry'
import type { LiveBox } from './worldTypes'

/** a link with a load cell, on its part */
interface LoadCell {
  name: string
  body: Body
  id: number
  /** the link's box half extents, m */
  he: Vec3
}

export class LoadCells {
  private readonly byPart = new Map<string, LoadCell[]>()
  private readonly scale: CargoGeometry

  constructor(
    private readonly system: RigidWorld,
    private readonly cargo: CargoRegistry,
    private readonly boxes: readonly LiveBox[],
    private readonly holds: BodyHolds,
    private readonly dt: number,
  ) {
    this.scale = new CargoGeometry(system)
  }

  /** a part's load-cell links, as built (replacing what it had; none clears it) */
  set(partId: string, cells: { name: string; body: Body; he: Vec3 }[]): void {
    this.rev++
    for (const c of this.byPart.get(partId) ?? []) this.scale.wasm.forget_scale(c.id)
    if (cells.length === 0) this.byPart.delete(partId)
    else this.byPart.set(partId, cells.map((c) => ({ name: c.name, body: c.body, id: c.body.id, he: c.he })))
  }

  /** counts the changes to which parts have load cells */
  rev = 0

  /** does this part have load cells? */
  has(partId: string): boolean {
    return this.byPart.has(partId)
  }

  /** The captured contact layout uses the same body IDs as the live rig. */
  bindingsOf(partId: string) {
    return this.byPart.get(partId)?.map(({ name, id, he }) => ({ name, body: id, half: he }))
  }

  /** kg on each of a part's load-cell links this tick (ctx.weight), or undefined when it has none */
  readingsOf(partId: string, contacts?: Record<string, boolean>): Record<string, number> | undefined {
    const cells = this.byPart.get(partId)
    if (!cells) return undefined
    const out: Record<string, number> = {}
    for (const c of cells) out[c.name] = this.measure(c, contacts)
    return out
  }

  clear(): void {
    this.rev++
    for (const cells of this.byPart.values()) for (const c of cells) this.scale.wasm.forget_scale(c.id)
    this.byPart.clear()
  }


  private measure(cell: LoadCell, contacts?: Record<string, boolean>): number {
    if (contacts) contacts[cell.name] = false
    const snap = this.cargo.stepSnapshot()
    const p = cell.body.position
    if (this.boxes.length >= GRID_MIN_ROWS) this.cargo.ensureRowGrid()
    const reach = Math.hypot(cell.he[0], cell.he[2]) + this.cargo.maxRowRadius + 1e-6
    const near = this.cargo.rowsNear(p[0] - reach, p[2] - reach, p[0] + reach, p[2] + reach)
    const n = near?.length ?? this.boxes.length
    const d = this.scale.data(10 + 16 * n)
    d.set(p)
    d.set(cell.body.rotation, 3)
    d.set(cell.he, 7)
    let at = 10
    for (let k = 0; k < n; k++) {
      const i = near ? near[k]! : k
      const b = this.boxes[i]!
      if (this.holds.holders.has(b.id)) continue
      if (contacts) contacts[cell.name] ||= this.system.touching(b.body.id, cell.id)
      const active = this.cargo.activity.active(b)
      const state = this.system.state(b.body.id)
      d[at++] = b.body.id
      d[at++] = +active
      d[at++] = state[16]! // mass
      d[at++] = state[8]! // vertical velocity
      d[at++] = state[13]! // horizontal centre of mass
      d[at++] = state[15]!
      for (let j = 0; j < 7; j++) d[at++] = snap[i * 7 + j]!
      d[at++] = b.hx
      d[at++] = b.hy
      d[at++] = b.hz
    }
    this.scale.data(at)
    return this.scale.wasm.weigh(cell.id, this.dt)
  }
}
