import type { BoxFrame } from '../core/frame'
import type { CargoRegistry } from './cargoRegistry'
import { cargoLayout } from './frameBuild'

type Cargo = Pick<CargoRegistry, 'boxes' | 'changes' | 'listRev' | 'stepSnapshot' | 'motionColumns' | 'shapeRefs' | 'frameTemplate'>

/** Each consumer follows its own revision. This never drains a publication.
 * Owned columns last until the next read. Borrowed columns also expire on
 * the next step, edit or growth of solver memory. */
export class CargoColumns {
  private copy?: Pick<BoxFrame, 'positions' | 'quats'>
  private layout = -1
  private revision = -1
  private data?: ReturnType<typeof cargoLayout>
  private rows = new Uint32Array(0)

  constructor(readonly borrow: boolean) {}

  read(c: Cargo, simTime: number) {
    const count = c.boxes.length
    if (this.layout !== c.listRev) {
      this.layout = c.listRev
      this.revision = -1
      this.data = cargoLayout(c.boxes, c.shapeRefs)
      this.copy = undefined
      if (!this.borrow) this.rows = new Uint32Array(count)
    }
    c.stepSnapshot()
    const changes = c.changes.since(this.revision)
    let moved: Uint32Array | undefined
    if (c.changes.revision === this.revision) moved = this.rows.subarray(0, 0)
    else if (changes) {
      moved = changes.rows.subarray(0, changes.length)
      if (!this.borrow) {
        this.rows.set(moved)
        moved = this.rows.subarray(0, changes.length)
      }
    }
    this.revision = c.changes.revision
    let columns = this.copy
    if (this.borrow) {
      columns = c.motionColumns()
    } else if (!columns || moved?.length !== 0) {
      const native = c.motionColumns()
      if (columns && moved && moved.length * 8 < count) {
        for (const row of moved) {
          const p = 3 * row, q = 4 * row
          for (let k = p; k < p + 3; k++) columns.positions[k] = native.positions[k]!
          for (let k = q; k < q + 4; k++) columns.quats[k] = native.quats[k]!
        }
      } else {
        columns = this.copy ??= {
          positions: new Float32Array(3 * count), quats: new Float32Array(4 * count),
        }
        columns.positions.set(native.positions)
        columns.quats.set(native.quats)
      }
    }
    return { ...this.data!, ...columns, simTime, moved, loads: c.frameTemplate.loadsFor(this.layout, c.boxes) }
  }
}
