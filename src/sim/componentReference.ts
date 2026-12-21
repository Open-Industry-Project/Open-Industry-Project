import type { PartContext } from '../core/parts/partApi'
import { ComponentIR } from '../core/parts/componentIR'
import type { ComponentOp } from '../core/parts/componentProgram'
import { logicReference } from './componentLogicReference'
import { directMotion } from './componentReferenceMotion'
import type { BehaviorInput, BehaviorOutput, CargoOp } from './behaviorTypes'
import { cargoRequest, cargoSample } from './cargoPort'
import { DeviceRuntime, Output, Sample } from './deviceRuntime'
import { sinkReadout, sinkDisplay } from './sinkReadout'

function arena() { return { devices: new DeviceRuntime(), ir: new ComponentIR() } }

const shared = arena()
let spareTimerArena: ReturnType<typeof arena> | undefined

/** Source clocks advance together. Give each independently stepped source
 * its own plan. Other handles share a plan with disjoint Rust slots. */
function bind(ops: readonly ComponentOp[]) {
  const timed = ops.some(op => op.kind === 'spawner')
  const owner = timed ? spareTimerArena ?? arena() : shared
  if (timed) spareTimerArena = undefined
  const { devices, ir } = owner
  const slots: number[] = []
  const position = new Float64Array(ops.length).fill(NaN)
  const latch = new Uint8Array(ops.length)
  function release() {
    for (const row of slots) {
      devices.release(row, ir.ops[row]!)
      ir.remove(row)
    }
    if (timed) spareTimerArena = owner
  }
  try {
    for (const op of ops) {
      const row = ir.add(op)
      const index = slots.length
      slots.push(row)
      devices.bind(ir, row)
      if ('joint' in op) latch[index] = Number(op.initial)
      if (op.kind === 'positionDrive') position[index] = 0
    }
  } catch (error) {
    release()
    throw error
  }
  const feedback = ops.some(op => op.kind === 'logic' ? op.inputs.some(port => port.previous)
    : op.kind === 'surfaceDrive' ? op.runFrom : op.kind === 'positionDrive' && op.targetFrom)
  return { devices, ir, slots, position, latch, feedback, release }
}

/** Standalone SDK, validation and preview calls use public context accessors
 * for diagnostics and wake tracking. Indexed placements never bind these slots. */
export function componentReference(ops: readonly ComponentOp[]) {
  let plan: ReturnType<typeof bind> | undefined
  function step(ctx: PartContext, outputs?: BehaviorOutput['tags'], input?: BehaviorInput, out?: { cargo: CargoOp[] }) {
    const { devices, ir, slots, position, latch, feedback } = plan ??= bind(ops)
    if (feedback) ctx.again()
    devices.advance(ctx.dt)
    const wasm = devices.wasm
    for (let i = 0; i < ops.length; i++) {
      const r = ops[i]!
      const row = slots[i]!
      if (r.kind === 'logic') {
        logicReference(devices, row, r, ctx, outputs)
      } else if ('enable' in r) {
        ctx.again()
        const sample = cargoSample(r, input)
        const data = devices.commands(1)
        data[0] = row
        data[1] = 1
        data[2] = r.kind === 'cargoMass' ? 4 : r.type === 'BOOL' ? 1 : r.type === 'INT' ? 2 : r.type === 'DINT' ? 3 : 0
        data[3] = sample ?? NaN
        data[4] = Number(sample !== null)
        data[5] = Number(r.enableFrom ? outputs?.[r.enableFrom] ?? 0 : !!r.enable && !!r.value && ctx.readTag(r.enable))
        data[6] = r.valueFrom ? Number(outputs?.[r.valueFrom] ?? 0)
          : !r.value ? 0 : r.type === 'BOOL' ? Number(ctx.readTag(r.value)) : ctx.readNumber(r.value)
        const result = devices.execute(1, ctx.dt)
        const valid = !!(result[1]! & Output.High)
        if (r.tag && r.type === 'BOOL') ctx.writeTag(r.tag, valid && !!sample)
        else if (r.tag) ctx.writeNumber(r.tag, valid ? sample! : 0)
        if (r.valid) ctx.writeTag(r.valid, valid)
        if ((result[1]! & Output.Write) && out) {
          if (!out.cargo.length) out.cargo = []
          out.cargo.push(cargoRequest(r, result[6]!))
        }
      } else if (r.kind === 'contact') {
        if (r.tag) ctx.writeTag(r.tag, ctx.contact(r.link))
      } else if (r.kind === 'loadCell') {
        if (r.tag) ctx.writeNumber(r.tag, ctx.weight(r.link))
      } else if ('requires' in r) {
        const extension = r.requires < 0 ? 1 : position[r.requires]!
        if (r.kind === 'spawner') {
          const command = !!r.product && (!r.tag || ctx.readTag(r.tag))
          if (wasm.component_source(row, extension, command, ctx.dt)) ctx.spawn({ part: r.product, offset: r.offset })
          if (wasm.component_enabled(extension, command)) ctx.again()
          const count = devices.physicalResult[0]!
          ctx.display('spawned', count)
          if (r.count) ctx.writeNumber(r.count, count)
        } else {
          const on = !!wasm.component_enabled(extension, !!r.tag && ctx.readTag(r.tag))
          if (r.kind === 'gripper') {
            ctx.grips[r.gripper] = on
            if (r.holdingTag) ctx.writeTag(r.holdingTag, ctx.measured.grips[r.gripper] === true)
          }
          if (r.lamp) ctx.lamps[r.lamp] = on
        }
      } else if (r.kind === 'despawner') {
        const blocked = !!r.tag && ctx.readTag(r.tag)
        const occupied = ctx.zone(r.zone) > 0
        let n = 0, age = 0
        if (!blocked && occupied) {
          const filter = r.only ? { part: r.only } : undefined
          n = ctx.zone(r.zone, filter)
          age = ctx.zoneAge(r.zone, filter)
        }
        if (wasm.component_sink(row, blocked, occupied, n, age)) ctx.despawn(r.zone)
        const result = devices.physicalResult
        const values = sinkReadout({ count: result[0]!, time: result[1]! }, ctx.simTime + ctx.dt)
        const { count, rate, cycle, readout } = sinkDisplay(values)
        ctx.display('count', count)
        ctx.display('rate', rate)
        ctx.display('cycle', cycle)
        ctx.display('readout', readout)
        if (r.count) ctx.writeNumber(r.count, count)
        if (r.rate) ctx.writeNumber(r.rate, rate)
        if (r.cycle) ctx.writeNumber(r.cycle, cycle)
        ctx.again()
      } else if ('joint' in r) {
        const stroke = directMotion().move(ctx, ir, row, r, position[i]!, latch[i]!)
        const at = position[i] = stroke.positions[0]!
        latch[i] = stroke.latch[0]!
        const on = !!stroke.on[0]
        const command = r.kind === 'transfer' ? r.setpoint ? ctx.readNumber(r.setpoint) : r.speed : 0
        const flags = wasm.component_actuator(row, at, on, command, r.kind === 'transfer' && r.fpm, ctx.forward.x, ctx.forward.z)
        const result = devices.physicalResult
        ctx.joints[r.joint] = result[0]!
        if (r.hand) ctx.report(r.hand, on)
        if (r.kind === 'cylinder') {
          if (r.homeLamp) ctx.lamps[r.homeLamp] = !!(flags & Output.Lit)
          if (r.awayLamp) ctx.lamps[r.awayLamp] = !(flags & Output.Lit)
        } else if (r.kind === 'gate' && r.tag) ctx.writeTag(r.tag, !!(flags & Output.High))
        else if (r.kind === 'jointActuator' && r.positionTag) ctx.writeNumber(r.positionTag, result[0]!)
        else if (r.kind === 'transfer') {
          ctx.report(r.speedParam, result[1]!)
          if (r.fpm) ctx.report(r.fpmSpeedParam!, Math.round(result[1]! / 0.00508))
          ctx.setSurfaceVelocity({ x: result[2]!, y: 0, z: result[3]! })
        }
      } else if (r.kind === 'surfaceDrive') {
        position[i] = directMotion().drive(ctx, r, position[i]!, outputs)
      } else if (r.kind === 'lampBank') {
        const driven = !!r.tag && ctx.tagDriven(r.tag)
        const data = devices.commands(1)
        data[0] = row
        data[1] = 1
        data[2] = (driven ? ctx.readNumber(r.tag) : r.value) >>> 0
        data[3] = r.mask
        data[4] = !driven && ctx.used() ? r.testSeconds : 0
        const result = devices.execute(1, ctx.dt)
        if (result[1]! & Output.Again) ctx.again()
        ctx.report(r.maskParam, result[2]!)
        const lit = result[3]!
        for (let j = 0; j < r.lamps.length; j++) ctx.lamps[r.lamps[j]!] = !!(lit & (1 << j))
      } else if (r.kind === 'positionDrive') {
        const data = devices.commands(1)
        data[0] = row
        data[1] = 1
        data[2] = position[i]!
        data[3] = r.targetFrom ? Number(outputs?.[r.targetFrom] ?? 0)
          : r.tag && ctx.tagDriven(r.tag) ? ctx.readNumber(r.tag) : NaN
        data[4] = r.min
        data[5] = r.max
        data[6] = r.speed
        const result = devices.execute(1, ctx.dt)
        const value = position[i] = result[2]!
        ctx.joints[r.axis] = value
        if (r.positionTag) ctx.writeNumber(r.positionTag, value)
        if (r.inPositionTag) ctx.writeTag(r.inPositionTag, !!(result[1]! & Output.High))
        if (result[1]! & Output.Again) ctx.again()
      } else {
        const controlled = (r.kind === 'curtain' || r.kind === 'presence') && r.tag && ctx.tagDriven(r.tag)
        const muting = r.kind === 'curtain' && !!r.muting && ctx.readTag(r.muting)
        const flags = devices.beam(row, r, input?.beams, Sample.Force, controlled ? Number(ctx.readTag(r.tag)) : -1, muting)
        const lit = !!(flags & Output.Lit)
        if (r.kind === 'curtain') {
          ctx.lamps[r.clearLamp] = lit
          ctx.lamps[r.stopLamp] = !lit
          ctx.lamps[r.mutingLamp] = !!(flags & Output.Muting)
          if (r.tag) ctx.writeTag(r.tag, lit)
        } else {
          if (r.lamp) ctx.lamps[r.lamp] = lit
          if (!r.tag || !(flags & Output.Write)) continue
          if (r.kind === 'presence') ctx.writeTag(r.tag, !!(flags & Output.High))
          else ctx.writeNumber(r.tag, devices.physicalResult[0]!)
        }
      }
    }
  }
  step.dispose = () => plan?.release()
  return step
}
