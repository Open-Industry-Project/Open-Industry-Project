import { ComponentIR } from '../core/parts/componentIR'
import { qFromAxisAngle } from '../core/rig/rigPose'
import type { BladeStop } from './beltProject'
import { ComponentSchedule, JointOutput } from './componentSchedule'
import type { RigPoseSource } from './rigKinematics'
import { snapshotRigInputs } from './worldTypes'

export interface StopMotion {
  readonly positions: Float64Array
  readonly previous: Float64Array
  readonly changed: boolean
}

export interface Stroke {
  position: number
  latch: number
  used: boolean
}

/** The same OIP1 commands drive the joint readout, world poses and the
 * moving collision plane. Travel always starts at the previous tick. */
export function beltStops(stops: BladeStop[] = []) {
  const ir = new ComponentIR()
  const schedule = new ComponentSchedule(ir)
  const positions = new Float64Array(stops.length)
  const previous = new Float64Array(stops.length)
  const byId = new Map<string, number>()
  const outputs = new Map<string, JointOutput>()
  const rows = stops.map(({ id, op, geo, params, pos, yaw }, i) => {
    const row = ir.add(op)
    schedule.attachFixed(row)
    byId.set(id, i)
    const rig: RigPoseSource = { geo, params, pos, scale: 1, inclineRad: 0, rootQuat: qFromAxisAngle([0, 1, 0], yaw),
      applied: snapshotRigInputs({}, pos, yaw) }
    return { id, yaw, op, row, rig, output: JointOutput.bind(outputs, op.joint), active: op.initial, normalized: NaN, used: false }
  })
  let changed = false
  let revision = 0

  function prepare() {
    if (changed) previous.set(positions)
    for (const b of rows) if (b.used) {
      b.used = false
      schedule.toggle(b.row)
    }
    changed = schedule.pending !== 0
  }

  function update(i: number, position: number, active: boolean) {
    const b = rows[i]!
    const distance = positions[i] = position * b.op.stroke
    b.normalized = position
    b.active = active
    const joints = b.output.at(distance)
    if (joints !== b.rig.applied!.joints) b.rig.applied = snapshotRigInputs({ joints }, b.rig.pos, b.yaw)
  }

  function publish() {
    if (!changed) return
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!.row
      if (!schedule.dirty[row]) continue
      schedule.dirty[row] = 0
      const motion = ir.motion[row]!
      update(i, schedule.positions[motion]!, schedule.on[motion] === 1)
    }
    revision++
  }

  function capture(): Stroke[] {
    return rows.map(b => ({ position: b.normalized, latch: +b.active, used: b.used }))
  }

  function restore(saved: Stroke[]) {
    for (let i = 0; i < saved.length; i++) {
      const b = rows[i]!, { position, latch, used } = saved[i]!
      b.used = used
      if (Number.isNaN(position)) continue
      schedule.restoreMotion(b.op, position, latch)
      update(i, position, !!latch)
    }
    previous.set(positions)
  }

  return {
    schedule, rows, positions, previous, prepare, publish, capture, restore,
    get revision() { return revision },
    get changed() { return changed },
    stateBytes() {
      const values = new Float64Array(rows.length * 3)
      for (let i = 0; i < rows.length; i++) {
        const b = rows[i]!
        values[3 * i] = b.normalized
        values[3 * i + 1] = +b.active
        values[3 * i + 2] = +b.used
      }
      return new Uint8Array(values.buffer)
    },
    has(id: string) { return byId.has(id) },
    jointPose(id: string, before: boolean) {
      const i = byId.get(id)
      if (i !== undefined) return { [rows[i]!.op.joint]: (before ? previous : positions)[i]! }
    },
    rig(id: string) {
      const index = byId.get(id)
      if (index !== undefined) return rows[index]!.rig
    },
    use(id: string) {
      const index = byId.get(id)
      if (index !== undefined) rows[index]!.used = true
    },
  }
}
