import { palletStandardSize } from '../core/pallet'
import type { PartContext } from '../core/parts/partApi'

const positions = Array.from({ length: 10 }, (_, i) => `pos#${i}`)

// The last 15 columns hold the cycle state in signals/src/builtin_dispenser.rs.
const enum Col {
  Capacity, Stock, AutoFeed, AutoRefill, LiftSpeed, ForkTime,
  Dt, Driven, Request, Enabled, Seat, Second, Held, Bay, Magazine, Measured, Clock,
  Lift, Fork, Ready, Low, Busy, Dispensed, Level, Wake, Closed, SpawnCount,
  SpawnY, GripY = SpawnY + 8, Width = GripY + 10 + 15,
}

function palletColor(value: string): [number, number, number] {
  const hex = (value || '').replace('#', '')
  if (hex.length < 6) return [1, 1, 1]
  const channel = (at: number) => {
    const n = parseInt(hex.slice(at, at + 2), 16)
    return Number.isFinite(n) ? n / 255 : 0.5
  }
  return [channel(0), channel(2), channel(4)]
}

export function dispenser(run: (data: Float64Array) => void) {
  const data = new Float64Array(Col.Width)
  const pose = { position: [0, 0, 0] as [number, number, number] }
  let count = -1
  const tick = (ctx: PartContext) => {
    const p = ctx.params
    if (count < 0) {
      count = ctx.arrayCount('pos')
      data[Col.Capacity] = Number(p.capacity)
      data[Col.Stock] = Number(p.stock)
      data[Col.AutoFeed] = Number(p.autoFeed)
      data[Col.AutoRefill] = Number(p.autoRefill)
      data[Col.LiftSpeed] = Number(p.liftSpeed)
      data[Col.ForkTime] = Number(p.forkTime)
    }

    const dispense = p.dispenseTag as string, enable = p.enableTag as string
    const driven = ctx.tagDriven(dispense)
    const enabled = !ctx.tagDriven(enable) || ctx.readTag(enable) === true
    data[Col.Dt] = ctx.dt
    data[Col.Driven] = Number(driven)
    data[Col.Request] = Number(driven ? ctx.rising(dispense) : ctx.used())
    data[Col.Enabled] = Number(enabled)
    data[Col.Seat] = ctx.zone('seat')
    data[Col.Second] = ctx.zone('second')
    data[Col.Held] = ctx.zone('held')
    data[Col.Bay] = ctx.zone('bay')
    data[Col.Magazine] = ctx.zone('magazine')
    let measured = 0
    for (let i = 0; i < positions.length; i++) if (ctx.measured.grips[positions[i]!]) measured |= 1 << i
    data[Col.Measured] = measured
    data[Col.Clock] = ctx.clock(1)
    run(data)

    for (let i = 0; i < data[Col.SpawnCount]!; i++) {
      ctx.spawn({
        kind: 'pallet', size: palletStandardSize(p.palletSize), color: palletColor(p.palletColor as string),
        mass: p.mass as number, offset: [0, data[Col.SpawnY + i]!, 0],
      })
    }
    ctx.joints.lift = data[Col.Lift]!
    ctx.joints.forkW = data[Col.Fork]!
    ctx.joints.forkE = data[Col.Fork]!
    for (let i = 0; i < count; i++) {
      // An edited rig can have extra copies beyond the ten magazine positions.
      pose.position[1] = i < positions.length ? data[Col.GripY + i]! : -40
      ctx.setSubPose('pos', pose, i)
      ctx.setGrip('pos', i < positions.length && !!(data[Col.Closed]! & (1 << i)), i)
    }
    const wake = data[Col.Wake]!
    if (wake < 0) ctx.again()
    else if (wake > 0) ctx.wakeAt(wake)
    ctx.lamps.ready = !!data[Col.Ready]
    ctx.lamps.low = !!data[Col.Low]
    if (p.busyTag) ctx.writeTag(p.busyTag as string, !!data[Col.Busy])
    if (p.bayTag) ctx.writeTag(p.bayTag as string, !!data[Col.Bay])
    if (p.countTag) ctx.writeNumber(p.countTag as string, data[Col.Dispensed]!)
    if (p.levelTag) ctx.writeNumber(p.levelTag as string, data[Col.Level]!)
  }
  return { tick, state: data }
}
