import type { CargoChanges } from '../core/cargoChanges'
import type { RigidWorld } from './rigidWorld'

/** All readers share the Rust pose snapshot and this floor index. */
export class NativeGrid {
  private count = 0
  private candidates?: Uint32Array
  private readonly selected: number[] = []

  constructor(readonly system: RigidWorld) {}

  get rows(): Uint32Array {
    const { module, world } = this.system
    if (!this.candidates?.byteLength) {
      const p = module.sensor_buffer(world, 1, 0)
      this.candidates = new Uint32Array(module.memory.buffer, p, this.count)
    }
    return this.candidates
  }

  update(n: number, revision: number, delta: CargoChanges | undefined): boolean {
    if (delta && !delta.length) return false
    const { module, world } = this.system
    if (!delta) {
      this.count = n
      this.candidates = undefined
    }
    return !!module.grid(world, revision, delta?.length ?? -1)
  }

  query(x0: number, z0: number, x1: number, z1: number): number {
    return this.system.module.rows(this.system.world, x0, z0, x1, z1)
  }

  /** A consumer can call the solver while iterating. Keep the rows off its heap. */
  rowsNear(x0: number, z0: number, x1: number, z1: number): readonly number[] | null {
    const n = this.query(x0, z0, x1, z1)
    if (n < 0) return null
    const rows = this.rows
    this.selected.length = 0
    for (let i = 0; i < n; i++) this.selected.push(rows[i]!)
    return this.selected
  }
}
