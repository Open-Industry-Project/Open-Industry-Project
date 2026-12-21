import { componentDefinitions } from './componentDefinition'
import { growColumn } from './componentColumn'
import type { ComponentOp } from './componentProgram'

export type Actuator = Extract<ComponentOp, { joint: string }>

/** Slots survive attachment reordering. Reuse holes without moving unrelated
 * instructions or their signal subscriptions. */
export class ComponentIR {
  private readonly free: number[] = []
  private readonly freeMotion: number[] = []
  readonly ops: (ComponentOp | undefined)[] = []
  private actuatorCount = 0
  stroke = new Float64Array(0)
  travel = new Float64Array(0)
  retract = new Float64Array(0)
  prerequisite = new Int32Array(0)
  readonly dependents: (number[] | undefined)[] = []
  code = new Uint8Array(0)
  motion = new Uint32Array(0)
  range = new Float64Array(0)
  nc = new Uint8Array(0)

  add(op: ComponentOp): number {
    const row = this.free.pop() ?? this.ops.length
    if (row === this.code.length) {
      const n = Math.max(16, row * 2)
      this.prerequisite = growColumn(this.prerequisite, n)
      this.code = growColumn(this.code, n)
      this.motion = growColumn(this.motion, n)
      this.range = growColumn(this.range, n)
      this.nc = growColumn(this.nc, n)
    }
    this.prerequisite[row] = -1
    this.ops[row] = op
    this.code[row] = componentDefinitions[op.kind].code
    if ('joint' in op) {
      const i = this.freeMotion.pop() ?? this.actuatorCount++
      if (i === this.stroke.length) {
        const n = Math.max(16, i * 2)
        this.stroke = growColumn(this.stroke, n)
        this.travel = growColumn(this.travel, n)
        this.retract = growColumn(this.retract, n)
      }
      this.motion[row] = i
      this.nc[row] = Number(op.kind === 'gate' && op.nc)
      this.stroke[i] = op.stroke
      this.travel[i] = 'seconds' in op ? op.seconds : op.rate
      if (op.kind === 'cylinder') this.retract[i] = op.retract
    } else if ('beam' in op) {
      this.range[row] = 'range' in op ? op.range : 0
      this.nc[row] = Number('nc' in op && op.nc)
    }
    return row
  }

  /** Rebuild local edges after an edit, including rows kept from the prior program. */
  connect(rows: readonly number[]): void {
    for (const row of rows) {
      this.prerequisite[row] = -1
      this.dependents[row] = undefined
    }
    for (const row of rows) {
      const op = this.ops[row]!
      if (!('requires' in op) || op.requires < 0) continue
      const source = rows[op.requires]!
      this.prerequisite[row] = this.motion[source]!
      const targets = this.dependents[source] ??= []
      targets.push(row)
    }
  }

  remove(row: number): void {
    this.dependents[row] = undefined
    const op = this.ops[row]!
    const i = this.motion[row]!
    if ('joint' in op) {
      this.freeMotion.push(i)
    }
    this.ops[row] = undefined
    this.free.push(row)
  }
}
