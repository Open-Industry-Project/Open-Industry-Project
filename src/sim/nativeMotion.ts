import type { ComponentIR } from '../core/parts/componentIR'
import type { BindColumn } from './factoryKernel'

/** Each motion slot keeps its state across ticks. Only the active queue is
 * compacted. The row column maps stroke slots back to component instructions. */
export class NativeMotion {
  positions: Float64Array = new Float64Array(0)
  private stroke: Float64Array = new Float64Array(0)
  private travel: Float64Array = new Float64Array(0)
  private retract: Float64Array = new Float64Array(0)
  queue: Uint32Array = new Uint32Array(0)
  row: Uint32Array = new Uint32Array(0)
  private slot: Int32Array = new Int32Array(0)
  edges: Uint32Array = new Uint32Array(0)
  private flags: Uint8Array = new Uint8Array(0)
  moving: Uint8Array = new Uint8Array(0)
  on: Uint8Array = new Uint8Array(0)
  latch: Uint8Array = new Uint8Array(0)

  bind(bind: BindColumn, n: number): void {
    this.positions = bind(this.positions, n)
    this.stroke = bind(this.stroke, n)
    this.travel = bind(this.travel, n)
    this.retract = bind(this.retract, n)
    this.queue = bind(this.queue, n)
    this.row = bind(this.row, n)
    this.slot = bind(this.slot, n)
    this.edges = bind(this.edges, n + 1)
    this.flags = bind(this.flags, n)
    this.moving = bind(this.moving, n)
    this.on = bind(this.on, n)
    this.latch = bind(this.latch, n)
  }

  configure(ir: ComponentIR, row: number, slot: number, i = ir.motion[row]!, owner = row): void {
    const source = ir.motion[row]!
    const kind = ir.ops[row]!.kind
    this.row[i] = owner
    this.slot[i] = slot
    this.stroke[i] = ir.stroke[source]!
    this.travel[i] = ir.travel[source]!
    this.retract[i] = ir.retract[source]!
    this.flags[i] = (kind === 'cylinder' ? 3 : kind === 'jointActuator' ? 1 : kind === 'gate' ? 4 : 0) |
      (ir.nc[row] ? 8 : 0)
  }
}
