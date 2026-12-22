import { geometry } from '../core/cargoGeometry'
import type { Actuator, ComponentIR } from '../core/parts/componentIR'
import type { DriveOp } from '../core/parts/componentProgram'
import type { PartContext } from '../core/parts/partApi'
import type { BehaviorOutput } from './behaviorTypes'
import { kernelColumns, RampColumns } from './factoryKernel'
import { NativeMotion } from './nativeMotion'

const UNBOUND = -2

/** Direct SDK calls are synchronous. Borrow one motion and ramp slot, loading
 * the calling handle's previous position, latch or speed on every call. */
class DirectMotion extends RampColumns {
  private readonly stroke = new NativeMotion()
  private readonly ramp = {
    authored: new Float64Array(0), rated: new Float64Array(0), accel: new Float64Array(0),
    decel: new Float64Array(0), unit: new Float64Array(0), speed: new Float64Array(0),
  }
  private readonly kernel = kernelColumns(2, 1, 1, 1, bind => {
    this.stroke.bind(bind, 1)
    bind(Uint8Array.of(1)) // Every direct call supplies a new command.
  }, bind => this.bindRamps(bind, this.ramp, 1))

  private advance(stroke: boolean, dt: number) {
    const { wasm, words } = this.kernel
    if (wasm.oip_tick(words, 2, 1, 1, 1, Number(stroke), Number(!stroke), dt))
      throw Error('Invalid component motion step')
  }

  move(ctx: PartContext, ir: ComponentIR, row: number, op: Actuator, at: number, latch: number) {
    const driven = op.tag && ctx.tagDriven(op.tag)
    if (driven) this.kernel.numbers[0] = Number(ctx.readTag(op.tag))
    const stroke = this.stroke
    stroke.configure(ir, row, driven ? 0 : UNBOUND, 0, 0)
    stroke.positions[0] = at
    stroke.latch[0] = latch ^ Number(!!op.hand && ctx.used())
    stroke.moving[0] = 1
    this.advance(true, ctx.dt)
    if (stroke.moving[0]) ctx.again()
    return stroke
  }

  drive(ctx: PartContext, op: DriveOp, last: number, outputs?: BehaviorOutput['tags'], degrees = 0) {
    const { numbers } = this.kernel
    const gated = op.runFrom || (op.run && ctx.tagDriven(op.run))
    if (gated) numbers[0] = Number(op.runFrom ? !!outputs?.[op.runFrom] : ctx.readTag(op.run))
    if (op.setpoint) numbers[1] = ctx.readNumber(op.setpoint)
    this.gates[0] = gated ? 0 : UNBOUND
    this.setpoints[0] = op.setpoint ? 1 : UNBOUND
    const r = this.ramp
    r.authored[0] = op.authored
    r.unit[0] = op.unit
    r.rated[0] = op.rated
    r.accel[0] = op.accelTime
    r.decel[0] = op.decelTime
    r.speed[0] = last
    this.advance(false, ctx.dt)
    if (this.active[0]) ctx.again()
    publishDrive(ctx, op, r.speed[0]!, degrees)
    return r.speed[0]!
  }
}

function publishDrive(ctx: PartContext, op: DriveOp, current: number, degrees: number) {
  const sample = geometry.data(4)
  sample[0] = current
  sample[1] = op.sign
  sample[2] = op.rated
  sample[3] = op.unit
  geometry.wasm.drive_samples()
  const speed = sample[0]!
  if (op.fpm) ctx.report(op.fpmSpeedParam!, sample[3]!)
  if (!op.fpm || op.surface === 'roller') ctx.report(op.speedParam, speed)
  if (op.running) ctx.writeTag(op.running, !!sample[1])
  if (op.velocity) ctx.writeNumber(op.velocity, sample[2]!)
  if (op.encoder) ctx.countTravel({ speed, encoderTag: op.encoder.encoderKey, pulseTag: op.encoder.pulseKey, pulseEvery: op.encoder.pitch })

  const deck = geometry.data(10)
  deck[0] = ctx.forward.x
  deck[1] = ctx.forward.z
  deck[5] = ctx.position.x
  deck[6] = ctx.position.z
  const kind = op.surface === 'arc' ? 3 : op.surface === 'roller' ? 2 : 1
  geometry.wasm.deck_drive(kind, speed, op.cos, op.sin, op.radius)
  if (op.deck) {
    const own = { speed, heading: Number.isFinite(degrees) ? degrees * Math.PI / 180 : 0 }
    return ctx.setDeckDrive(op.deck, op.surface === 'arc' ? { arc: { center: { x: deck[5]!, z: deck[6]! }, omega: deck[7]! } } : own)
  }
  if (op.surface === 'arc') ctx.setArcSurfaceVelocity({ center: { x: deck[5]!, z: deck[6]! }, omega: deck[7]! })
  else ctx.setSurfaceVelocity({ x: deck[2]!, y: deck[3]!, z: deck[4]! })
}

let scratch: DirectMotion | undefined
export function directMotion() {
  return scratch ??= new DirectMotion()
}
