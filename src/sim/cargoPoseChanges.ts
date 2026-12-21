import type { CargoChanges } from '../core/cargoChanges'

/** Local consumers can read denser change sets than a recording should store. */
export class CargoPoseChanges implements CargoChanges {
  revision = 0
  full = true
  rows: Uint32Array = new Uint32Array(0)
  length = 0

  private readonly dense = { revision: -1, rows: this.rows, length: 0, full: false }

  /** Local readers can use the registry's exact list even when publication needs a full frame. */
  get local(): CargoChanges {
    return this.dense.revision === this.revision ? this.dense : this
  }

  since(revision: number): CargoChanges | undefined {
    const local = this.local
    return revision + 1 === local.revision && !local.full ? local : undefined
  }

  update(count: number, rebuild: boolean, rows: Uint32Array, changed: number): void {
    this.revision++
    this.rows = rows
    this.full = rebuild || changed > Math.max(16, count >>> 1)
    this.length = this.full ? 0 : changed
    if (this.full && !rebuild && changed < count) {
      this.dense.revision = this.revision
      this.dense.rows = rows
      this.dense.length = changed
    }
  }
}
