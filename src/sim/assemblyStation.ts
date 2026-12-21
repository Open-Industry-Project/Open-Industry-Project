import type { Pose } from '../core/cargoAssembly'
import { quatAt, vecAt } from '../core/cargoGeometry'
import type { AssemblySlot } from '../core/parts/partPackage'
import { registryRevision } from '../core/parts/partRegistry'
import { AssemblyCatalog } from './assemblyBodies'
import { writeMarks } from './cargoLoads'
import type { CargoRegistry } from './cargoRegistry'
import type { LiveBox } from './worldTypes'

function pose(d: Float64Array, at: number): Pose {
  return { p: vecAt(d, at), q: quatAt(d, at + 3) }
}

function clearSeat(piece: LiveBox) {
  delete piece.seat
  delete piece.seatOn
}

/** Keep declaration keys stable within a registry revision. Only the contact
 * host can report whether a requested compound body was actually created. */
export class AssemblyStation extends AssemblyCatalog {
  private layoutRev = -1
  private catalogRev = -1
  private poseRev = -1

  private sample(cargo: CargoRegistry, boxes: readonly LiveBox[], holders: ReadonlyMap<number, unknown>, start: boolean) {
    const snap = cargo.stepSnapshot()
    const layout = this.layoutRev !== cargo.listRev || this.catalogRev !== registryRevision()
    const poses = layout || (this.poseRev !== cargo.changes.revision && cargo.changes.since(this.poseRev)?.length !== 0)
    const d = this.kernel.data((layout ? 8 * boxes.length : 0) + (poses ? 7 * boxes.length : 0) + holders.size)
    let at = 0
    if (layout) for (const box of boxes) {
      d[at++] = box.id
      d[at++] = this.key(box.product)
      d[at++] = box.unit?.members[0]?.id ?? 0
      d[at++] = box.seatOn ?? 0
      d[at++] = this.key(box.seat)
      d[at++] = box.hx
      d[at++] = box.hy
      d[at++] = box.hz
    }
    if (poses) {
      d.set(snap.subarray(0, 7 * boxes.length), at)
      at += 7 * boxes.length
    }
    for (const id of holders.keys()) d[at++] = id
    this.kernel.wasm.station_rows(start, boxes.length, layout, poses)
    this.layoutRev = cargo.listRev
    this.catalogRev = registryRevision()
    this.poseRev = cargo.changes.revision
  }

  snap(cargo: CargoRegistry, boxes: readonly LiveBox[], holders: ReadonlyMap<number, unknown>,
    mark: (root: LiveBox, marks: Record<string, boolean>) => void, finish: (base: LiveBox) => void) {
    this.bind()
    this.sample(cargo, boxes, holders, true)
    const { kernel } = this
    let accepted = false
    for (;;) {
      const d = kernel.data(kernel.wasm.station_next(accepted))
      const action = d[d.length - 1]!
      if (!action) {
        const marks = new Map<LiveBox, Record<string, boolean>>()
        let at = 2
        for (let n = d[0]!; n; n--) {
          const root = boxes[d[at++]!]!, name = this.names[d[at++]!]!
          let group = marks.get(root)
          if (!group) marks.set(root, group = {})
          group[name] = !!d[at++]
        }
        for (const [root, group] of marks) mark(root, group)
        // Finishing can replace rows and reuse the planner's scratch buffer.
        const finished = Array.from(d.subarray(at, at + d[1]!), i => boxes[i]!)
        for (let i = at + d[1]!; i < d.length - 1; i++) clearSeat(boxes[d[i]!]!)
        for (const base of finished) if (boxes.includes(base)) finish(base)
        return
      }
      if (action === 1) {
        clearSeat(boxes[d[0]!]!)
        accepted = false
        continue
      }
      const bi = d[0]!, i = d[1]!, piece = boxes[i]!, seat = this.names[d[2]!]!, to = pose(d, 4)
      if (action === 2) {
        const unit = cargo.seatRow(bi, i, seat, to)
        accepted = !!unit
        if (unit && d[3] && piece.marks) writeMarks(unit, piece.marks)
      } else {
        cargo.putRow(i, to.p, to.q, cargo.rowVelocity(bi))
        piece.seat = seat
        piece.seatOn = boxes[bi]!.id
        accepted = true
      }
      if (accepted) this.sample(cargo, boxes, holders, false)
    }
  }

  split(anchor: LiveBox, piece: LiveBox, fixture: boolean) {
    this.bind()
    const { kernel } = this
    const left = anchor.unit?.members ?? [anchor], right = piece.unit?.members ?? [piece]
    const rows = kernel.data(4 * (left.length + right.length))
    this.members(rows, 0, left)
    this.members(rows, 4 * left.length, right)
    const d = kernel.data(kernel.wasm.station_split(left.length, fixture))
    const targets = [anchor.unit ?? anchor, piece.unit ?? piece]
    const marks = targets.map(t => ({ ...t.marks }))
    for (let i = 0; i < d.length; i += 3) {
      const group = marks[d[i]!]!, name = this.names[d[i + 1]!]!, action = d[i + 2]!
      if (action < 0) delete group[name]
      else if (action || group[name] === true) group[name] = !!action
    }
    targets.forEach((target, i) => { target.marks = marks[i]! })
  }

  finish(base: LiveBox, riders: number, held: boolean, seat: { base: LiveBox; slot: AssemblySlot } | null) {
    const { kernel } = this
    const nested = !!base.unit && base.unit.members[0] !== base
    const n = kernel.wasm.station_finish(this.key(base.product), base.unit?.members.length ?? 0, riders, nested, held,
      this.key(seat?.base.product), this.key(seat?.slot.name))
    if (!n) return
    const d = kernel.data(n)
    const marks: Record<string, boolean> = {}
    for (let i = 14; i < n; i += 2) marks[this.names[d[i]!]!] = !!d[i + 1]
    return { marks, offset: pose(d, 0), seat: nested && seat ? { base: seat.base, slot: seat.slot.name, local: pose(d, 7) } : null }
  }
}
