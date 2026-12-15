import type { CargoRegistry } from './cargoRegistry'
import { GRID_CELL as CELL, GRID_MAX_CELLS, GRID_MIN_ROWS, reachesBeams } from './cargoRegistry'
import type { BehaviorRecord } from './worldTypes'

// Buckets cover the horizontal footprint of each clear beam group, expanded
// by the same radius as SensorRegistry.nothingNear. A hash collision can only
// cause an extra visit. The ordinary sensing path still decides what was hit.
const key = (x: number, z: number) => Math.imul(x, 73856093) ^ Math.imul(z, 19349663)

export class BeamSchedule {
  private readonly cells = new Map<number, Set<BehaviorRecord>>()
  private readonly watched = new Map<BehaviorRecord, number[]>()
  private revision = -1
  private layout = -1
  private enabled = false

  get size(): number { return this.watched.size }

  clear(): void {
    this.cells.clear()
    this.watched.clear()
  }

  watch(b: BehaviorRecord, reach: number): boolean {
    const bounds = b.beamBounds
    if (!this.enabled || !bounds) return false
    const x0 = Math.floor((bounds.x0 - reach) / CELL)
    const x1 = Math.floor((bounds.x1 + reach) / CELL)
    const z0 = Math.floor((bounds.z0 - reach) / CELL)
    const z1 = Math.floor((bounds.z1 + reach) / CELL)
    if (!((x1 - x0 + 1) * (z1 - z0 + 1) <= GRID_MAX_CELLS && Math.max(Math.abs(x0), Math.abs(x1), Math.abs(z0), Math.abs(z1)) < 2 ** 31)) return false
    const keys: number[] = []
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        const k = key(x, z)
        let parts = this.cells.get(k)
        if (!parts) this.cells.set(k, parts = new Set())
        parts.add(b)
        keys.push(k)
      }
    }
    this.watched.set(b, keys)
    return true
  }

  forget(b: BehaviorRecord): void {
    const keys = this.watched.get(b)
    if (!keys) return
    this.watched.delete(b)
    for (const k of keys) {
      const parts = this.cells.get(k)
      if (parts?.delete(b) && !parts.size) this.cells.delete(k)
    }
  }

  /** Only the new position matters: a watched beam had no nearby body to leave it. */
  begin(cargo: CargoRegistry, pilot: boolean, beamParts: number, wake: (b: BehaviorRecord) => void): void {
    const changes = cargo.changes
    const consecutive = this.revision + 1 === changes.revision && this.layout === cargo.listRev
    this.layout = cargo.listRev
    this.revision = changes.revision
    // A full snapshot can just mean many moving boxes. When there are more
    // sensors than boxes, checking every box against the beam grid is cheaper
    // than sending every waiting sensor back through the part loop.
    const full = changes.full
    const boxes = cargo.boxes
    this.enabled = !pilot && (!full || boxes.length <= beamParts)
    if (!this.size) return
    if (!this.enabled || !consecutive) {
      for (const b of this.watched.keys()) wake(b)
      return
    }
    const count = full ? boxes.length : changes.length
    if (!count) return
    const snap = cargo.stepSnapshot()
    for (let j = 0; j < count; j++) {
      const row = full ? j : changes.rows[j]!
      const x = snap[row * 7]!, z = snap[row * 7 + 2]!
      const parts = this.cells.get(key(Math.floor(x / CELL), Math.floor(z / CELL)))
      if (!parts) continue
      for (const b of parts) {
        if (boxes.length < GRID_MIN_ROWS || reachesBeams(b.beamBounds!, boxes[row]!, x, snap[row * 7 + 1]!, z)) wake(b)
      }
    }
  }

  /** A spawn, removal or join can happen before a later sensor in the same step. */
  invalidate(wake: (b: BehaviorRecord) => void): void {
    this.enabled = false
    for (const b of this.watched.keys()) wake(b)
  }
}
