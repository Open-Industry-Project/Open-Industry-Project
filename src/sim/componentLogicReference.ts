import type { LogicOp } from '../core/parts/componentLogic'
import type { PartContext } from '../core/parts/partApi'
import { type DeviceRuntime, Output } from './deviceRuntime'
import type { BehaviorOutput } from './behaviorTypes'

/** SDK trials use the public context for inputs and outputs, and the same
 * checked Rust program as the batched simulation for the scan itself. */
export function logicReference(devices: DeviceRuntime, row: number, op: LogicOp,
  ctx: PartContext, outputs?: BehaviorOutput['tags']) {
  const commands = devices.commands(1)
  commands[0] = row
  commands[1] = 1
  const inputs = devices.logicIO(row, op)
  for (let i = 0; i < op.inputs.length; i++) {
    const { tag, previous } = op.inputs[i]!
    inputs[i] = previous ? Number(outputs?.[tag] ?? 0)
      : tag && ctx.tagDriven(tag) ? ctx.readNumber(tag) : NaN
  }
  const result = devices.execute(1, ctx.dt)
  if (result[1]! & Output.Again) ctx.again()
  const data = devices.logicIO(row, op)
  for (let i = 0; i < op.outputs.length; i++) {
    const { tag, type } = op.outputs[i]!
    if (!tag) continue
    const value = data[op.inputs.length + i]!
    if (type === 'BOOL') ctx.writeTag(tag, value !== 0)
    else ctx.writeNumber(tag, value)
  }
}
