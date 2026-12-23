import type { PartContext } from '../core/parts/partApi'
import { ComponentIR } from '../core/parts/componentIR'
import type { ComponentOp, RowPoseOp, TextOp, VehicleOp, ZoneOp } from '../core/parts/componentProgram'
import { logicReference } from './componentLogicReference'
import { releaseQueue } from './builtinFeed'
import { runner } from './builtinRuntime'
import { directMotion } from './componentReferenceMotion'
import type { BehaviorInput, BehaviorOutput, CargoOp } from './behaviorTypes'
import { cargoRequest, cargoSample, spawnRequest } from './cargoPort'
import { motionTrig } from '../core/motionTrig'
import { DeviceRuntime, Output, Sample } from './deviceRuntime'
import { sinkReadout, sinkDisplay } from './sinkReadout'

function arena() { return { devices: new DeviceRuntime(), ir: new ComponentIR() } }

const MAX_TEXT = 1024
const entries = (list: string) => list.split(',').map(s => s.trim())
/** Empty text would start every tag, so it matches only an empty one. */
const matches = (tag: string, text: string, compare: string) => tag === text ||
  (text !== '' && (compare === 'prefix' ? tag.startsWith(text) : compare === 'contains' && tag.includes(text)))

/** At most MAX_TEXT units, never half a character. */
function clip(text: string): string {
  if (text.length <= MAX_TEXT) return text
  const last = text.charCodeAt(MAX_TEXT - 1)
  return text.slice(0, last >= 0xd800 && last < 0xdc00 ? MAX_TEXT - 1 : MAX_TEXT)
}

function padded(n: number, digits: number): string {
  return n < 0 ? '-' + String(-n).padStart(digits - 1, '0') : String(n).padStart(digits, '0')
}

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
  // The target and speed of each servo's last accepted move.
  const sent: [number, number][] = []
  const feedback = ops.some(op => op.kind === 'logic' ? op.inputs.some(port => port.previous)
    : op.kind === 'surfaceDrive' ? op.runFrom || op.deck : op.kind === 'spawner' ? op.runFrom || op.runSlot !== undefined : 'targetFrom' in op || 'targetSlot' in op ||
    'enableFrom' in op || 'enableSlot' in op || op.kind === 'textSource' || op.kind === 'vehicle')
  return { devices, ir, slots, position, latch, sent, feedback, release }
}

/** Standalone SDK, validation and preview calls use public context accessors
 * for diagnostics and wake tracking. Indexed placements never bind these slots. */
export function componentReference(ops: readonly ComponentOp[], rowPlaces?: (row: string) => readonly (readonly number[])[]) {
  let plan: ReturnType<typeof bind> | undefined
  const script = ops[ops.length - 1]
  let queue: ReturnType<typeof releaseQueue> | undefined
  const places = new Map<string, readonly (readonly number[])[]>()
  /** A drive's target in PLC units, or NaN while it has none. The script runs last, so its outputs hold the
   *  preceding step's values. */
  function target(r: { tag: string; targetFrom?: string; targetSlot?: number }, { devices, slots }: ReturnType<typeof bind>,
    ctx: PartContext, outputs?: BehaviorOutput['tags']): number {
    if (r.targetSlot !== undefined && script?.kind === 'logic')
      return devices.logicIO(slots[ops.length - 1]!, script)[script.inputs.length + r.targetSlot]!
    return r.targetFrom ? Number(outputs?.[r.targetFrom] ?? 0) : r.tag && ctx.tagDriven(r.tag) ? ctx.readNumber(r.tag) : NaN
  }
  /** A zone effect's switch or value: a tag, or the script's output on the preceding step. */
  function level(tag: string, from: string | undefined, slot: number | undefined, { devices, slots }: ReturnType<typeof bind>,
    ctx: PartContext, outputs?: BehaviorOutput['tags']): number {
    if (slot !== undefined && script?.kind === 'logic') return devices.logicIO(slots[ops.length - 1]!, script)[script.inputs.length + slot]!
    if (from) return Number(outputs?.[from] ?? 0)
    return tag ? ctx.readNumber(tag) || Number(ctx.readTag(tag)) : 0
  }
  function zoneEffect(ctx: PartContext, r: Exclude<ZoneOp, { kind: 'zoneSensor' }>, bound: ReturnType<typeof bind>, outputs?: BehaviorOutput['tags']) {
    if (!level(r.tag, r.enableFrom, r.enableSlot, bound, ctx, outputs)) return
    if (r.kind === 'zoneMark') {
      if (!r.type) return ctx.mark(r.zone, r.mark, r.text ?? true)
      const value = level(r.setpoint, r.valueFrom, r.valueSlot, bound, ctx, outputs)
      ctx.mark(r.zone, r.mark, r.type === 'BOOL' ? !!value : value)
    } else if (r.kind === 'zoneDress') {
      ctx.dress(r.zone, { id: r.id, material: r.material, opacity: r.opacity,
        ...(r.limited && { upTo: level(r.setpoint, r.topFrom, r.topSlot, bound, ctx, outputs) }),
        ...(r.roll && { web: r.roll }) })
    } else if (r.kind === 'zoneJoin') ctx.join(r.zone)
    else ctx.become(r.zone, r.product)
  }
  function text(ctx: PartContext, r: TextOp, bound: ReturnType<typeof bind>, outputs?: BehaviorOutput['tags']) {
    const received = r.source ? ctx.readText(r.source) : ''
    if (r.kind === 'textMatch') {
      const at = r.indexTag ? entries(r.text).findIndex(e => matches(received, e, r.compare))
        : matches(received, r.text, r.compare) ? 0 : -1
      if (r.matchTag) ctx.writeTag(r.matchTag, at >= 0)
      if (r.indexTag) ctx.writeNumber(r.indexTag, at)
      if (r.lengthTag) ctx.writeNumber(r.lengthTag, received.length)
      return
    }
    if (!r.target) return
    let label = ''
    if (!r.switched || level(r.tag, r.enableFrom, r.enableSlot, bound, ctx, outputs)) {
      label = r.listed ? entries(r.text)[Math.trunc(level('', r.indexFrom, r.indexSlot, bound, ctx, outputs))] ?? '' : r.text
      label += received
      const mark = r.beam ? ctx.sense(r.beam).marks?.[r.mark] : undefined
      if (typeof mark === 'string' || typeof mark === 'number') label += mark
      if (r.numbered) label += padded(Math.trunc(level('', r.numberFrom, r.numberSlot, bound, ctx, outputs)) || 0, r.digits)
    }
    ctx.writeText(r.target, clip(label))
  }
  /** Runs after the script, so the items stand where this step put them. */
  function poseRow(ctx: PartContext, r: RowPoseOp, { devices, slots }: ReturnType<typeof bind>) {
    if (script?.kind !== 'logic') return
    const io = devices.logicIO(slots[ops.length - 1]!, script)
    let rest = places.get(r.row)
    if (!rest) places.set(r.row, rest = rowPlaces?.(r.row) ?? [])
    const turned = r.axes.slice(3).some(a => a)
    for (let i = 0; i < ctx.arrayCount(r.row); i++) {
      const v = r.axes.map((a, k) => a && i < a[1] ? io[script.inputs.length + a[0] + i]! / (k < 3 ? 1 : r.scale) : undefined)
      if (v.every(x => x === undefined)) continue
      const at = v.map((x, k) => x ?? (k < 3 ? rest[i]?.[k] ?? 0 : 0))
      if (!at.every(Number.isFinite)) continue
      ctx.setSubPose(r.row, { position: [at[0]!, at[1]!, at[2]!], ...(turned && { rotation: [at[3]!, at[4]!, at[5]!] as [number, number, number] }) }, i)
    }
    const value = ([first, count]: [number, number], i: number) => i < count ? io[script.inputs.length + first + i]! : 0
    const count = ctx.arrayCount(r.row)
    if (r.speed) for (let i = 0; i < count; i++) ctx.setSurfaceSpeed(value(r.speed, i), r.row, i)
    if (r.grip) for (let i = 0; i < count; i++) ctx.setGrip(r.row, value(r.grip, i) !== 0, i)
    if (r.holding?.[0]) for (let i = 0; i < r.holding[1]; i++)
      ctx.writeTag(`${r.holding[0]}[${i}]`, i < count && ctx.measured.grips[`${r.row}#${i}`] === true)
  }
  /** Runs after the script. The reported pose is the one this step moves to. */
  function driveBase(ctx: PartContext, r: VehicleOp, { devices, slots }: ReturnType<typeof bind>) {
    if (script?.kind !== 'logic') return
    const io = devices.logicIO(slots[ops.length - 1]!, script)
    const [a, b] = r.commands.map(slot => io[script.inputs.length + slot]!) as [number, number]
    const { forward, turn } = r.steer ? ctx.steer({ x: a, z: b }, { speed: r.speed, turnRate: r.turnRate })
      : { forward: a, turn: b / r.scale }
    ctx.drive(forward, turn)
    const yaw = ctx.heading() + turn * ctx.dt
    const [fx, fz] = [motionTrig.cos(yaw), -motionTrig.sin(yaw)]
    reportBase(r, ctx.position.x + fx * forward * ctx.dt, ctx.position.z + fz * forward * ctx.dt, motionTrig.atan2(-fz, fx),
      (tag, value) => ctx.writeNumber(tag, value))
  }
  function reportBase(r: VehicleOp, x: number, z: number, heading: number, write: (tag: string, value: number) => void) {
    if (r.xTag) write(r.xTag, x)
    if (r.zTag) write(r.zTag, z)
    if (r.headingTag) write(r.headingTag, heading * r.scale)
  }
  /** The script's first step reads where the vehicle was placed. */
  function placed(ctx: PartContext, outputs: BehaviorOutput['tags'] | undefined): BehaviorOutput['tags'] | undefined {
    const r = ops.find(op => op.kind === 'vehicle')
    if (!r) return outputs
    const start: NonNullable<BehaviorOutput['tags']> = {}
    reportBase(r, ctx.position.x, ctx.position.z, ctx.heading(), (tag, value) => { start[tag] = value })
    return { ...start, ...outputs }
  }
  function step(ctx: PartContext, outputs?: BehaviorOutput['tags'], input?: BehaviorInput, out?: { cargo: CargoOp[] }) {
    const { devices, ir, slots, position, latch, sent, feedback } = plan ??= bind(ops)
    if (feedback) ctx.again()
    devices.advance(ctx.dt)
    // Products change after every other effect, as in the Rust world.
    const changes: Extract<ZoneOp, { kind: 'zoneProduct' }>[] = []
    const wasm = devices.wasm
    for (let i = 0; i < ops.length; i++) {
      const r = ops[i]!
      const row = slots[i]!
      if (r.kind === 'logic') {
        logicReference(devices, row, r, ctx, placed(ctx, outputs))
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
          const local = r.runFrom || r.runSlot !== undefined
          const command = !!r.product && (local ? !!level('', r.runFrom, r.runSlot, plan, ctx, outputs) : !r.tag || ctx.readTag(r.tag))
          const release = !!wasm.component_source(row, extension, command, ctx.dt)
          let count = devices.physicalResult[0]!
          if (r.batch) {
            queue ??= releaseQueue(runner(6), r.batch, spawnRequest(r))
            count = queue(ctx, release)
          } else if (release) ctx.spawn(spawnRequest(r))
          if (wasm.component_enabled(extension, command)) ctx.again()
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
        position[i] = directMotion().drive(ctx, r, position[i]!, outputs, r.deck
          ? level(r.angle ?? '', r.angleFrom, r.angleSlot, plan, ctx, outputs) : 0)
        if (r.deck) ctx.again()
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
        const scale = r.scale ?? 1
        data[3] = r.command ? r.tag && ctx.readTag(r.tag) ? r.max : r.min : target(r, plan, ctx, outputs) / scale
        data[4] = r.min
        data[5] = r.max
        data[6] = r.speedTag ? Math.abs(ctx.readNumber(r.speedTag)) / scale : r.speed
        const result = devices.execute(1, ctx.dt)
        const value = position[i] = result[2]!
        ctx.joints[r.axis] = value
        if (r.positionTag) ctx.writeNumber(r.positionTag, value * scale)
        if (r.inPositionTag) ctx.writeTag(r.inPositionTag, !!(result[1]! & Output.High))
        if (r.atMinTag) ctx.writeTag(r.atMinTag, value <= r.min)
        if (r.atMaxTag) ctx.writeTag(r.atMaxTag, value >= r.max)
        if (result[1]! & Output.Again) ctx.again()
      } else if (r.kind === 'servoDrive') {
        // The same rules as engine/world/src/devices/servo.rs.
        const s = ctx.servos[r.servo]
        const asked = r.speedTag ? ctx.readNumber(r.speedTag) : r.speed
        if (!s || !r.motion) continue
        const { min, max, maxVelocity, wraps } = r.motion
        s.power(true)
        if (r.velocity) {
          const run = !!r.tag && ctx.readTag(r.tag)
          const v = run ? Math.max(-maxVelocity, Math.min(maxVelocity, asked / r.speedScale)) : 0
          s.moveVelocity(v)
          if (r.atSpeedTag) ctx.writeTag(r.atSpeedTag, v !== 0 && Math.abs(s.velocity - v) <= Math.abs(v) * 0.02)
        } else {
          const command = target(r, plan, ctx, outputs)
          const v = Math.min(maxVelocity, Math.abs(asked / r.speedScale))
          const last = sent[i]
          const fresh = !last || last[0] !== command || (last[1] !== v && !s.inPosition)
          const at = command / r.scale
          const goal = wraps ? at : Math.max(min, Math.min(max, at))
          if (Number.isFinite(command) && v > 0 && fresh && s.moveAbsolute(goal, { velocity: v }) > 0) sent[i] = [command, v]
          if (r.positionTag) ctx.writeNumber(r.positionTag, s.position * r.scale)
          if (r.inPositionTag) ctx.writeTag(r.inPositionTag, sent[i]?.[0] === command && s.inPosition &&
            Math.abs(goal - at) <= 1e-6 * Math.max(1, Math.abs(at)))
        }
        ctx.report(r.speedParam, asked)
        ctx.again()
      } else if (r.kind === 'zoneSensor') {
        const filter = r.product ? { part: r.product } : r.cargo ? { kind: r.cargo } : undefined
        const items = r.mark ? ctx.marked(r.zone, r.mark) : ctx.zone(r.zone, filter)
        if (r.countTag) ctx.writeNumber(r.countTag, items)
        if (r.presentTag) ctx.writeTag(r.presentTag, items > 0)
        if (r.ageTag) ctx.writeNumber(r.ageTag, ctx.zoneAge(r.zone, filter))
        ctx.again()
      } else if (r.kind === 'textMatch' || r.kind === 'textSource') {
        text(ctx, r, plan, outputs)
        ctx.again()
      } else if (r.kind === 'rowPose' || r.kind === 'vehicle') {
        ctx.again()
      } else if (r.kind === 'zoneProduct') {
        changes.push(r)
        ctx.again()
      } else if (r.kind === 'zoneMark' || r.kind === 'zoneDress' || r.kind === 'zoneJoin') {
        zoneEffect(ctx, r, plan, outputs)
        ctx.again()
      } else if (r.kind === 'magazine') {
        if (r.tag && ctx.rising(r.tag)) ctx.dispense(r.magazine)
        const m = ctx.magazine(r.magazine)
        if (r.countTag) ctx.writeNumber(r.countTag, m ? m.count : 0)
        if (r.emptyTag) ctx.writeTag(r.emptyTag, m ? m.empty : false)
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
    for (const r of changes) zoneEffect(ctx, r, plan, outputs)
    for (const r of ops) {
      if (r.kind === 'rowPose') poseRow(ctx, r, plan)
      else if (r.kind === 'vehicle') driveBase(ctx, r, plan)
    }
  }
  step.dispose = () => plan?.release()
  return step
}
