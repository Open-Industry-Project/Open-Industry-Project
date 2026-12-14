import type { CargoChanges } from '../core/cargoChanges'

/** One changed native pose can move several consecutive pieces of a joined pallet. */
export class CargoPoseChanges implements CargoChanges {
  revision = 0
  full = true
  rows = new Uint32Array(0)
  length = 0
  runs = new Uint32Array(0)
  runCount = 0
  private previous = new Uint32Array(0)

  update(bits: Uint32Array, ends: readonly number[], rebuild: boolean, changed?: Uint32Array, changedCount = 0): void {
    this.revision++
    const count = ends[ends.length - 1] ?? 0
    if (this.rows.length < count) {
      const cap = Math.max(count, this.rows.length * 2)
      this.rows = new Uint32Array(cap)
      this.runs = new Uint32Array(cap)
      rebuild = true
    }
    // Builds without native tracking compare the complete snapshot by float bits.
    if (!changed && this.previous.length < count * 7) {
      this.previous = new Uint32Array(this.rows.length * 7)
      rebuild = true
    }
    this.length = this.runCount = 0
    this.full = rebuild
    const prev = this.previous
    // At 10k moving rows, building half an index cost more than a full scan.
    const limit = Math.max(16, count >>> 3)
    if (!rebuild) {
      const n = changed ? changedCount : ends.length
      for (let i = 0; i < n; i++) {
        const r = changed ? changed[i]! : i
        if (!changed) {
          const p = r * 7
          if (bits[p] === prev[p] && bits[p + 1] === prev[p + 1] && bits[p + 2] === prev[p + 2] &&
              bits[p + 3] === prev[p + 3] && bits[p + 4] === prev[p + 4] && bits[p + 5] === prev[p + 5] && bits[p + 6] === prev[p + 6]) continue
        }
        const start = r === 0 ? 0 : ends[r - 1]!
        const end = ends[r]!
        if (this.length + end - start > limit) {
          this.full = true
          this.length = this.runCount = 0
          break
        }
        this.runs[this.runCount++] = r
        for (let row = start; row < end; row++) this.rows[this.length++] = row
      }
    }
    if (!changed && (this.full || this.length)) prev.set(bits.subarray(0, ends.length * 7))
  }
}
