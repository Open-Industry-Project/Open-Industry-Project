import type { PartContext, PartDefinition } from '../core/parts/partApi'

function waypoint(data: Float64Array, at: number, row: readonly number[]): void {
  data[at] = row[0]!
  data[at + 1] = row[1]!
  data[at + 2] = row[2] || 0
  data[at + 3] = row[3] || 0
}

/** Only the command row crosses into Rust. The accepted target and controller
 * state persist in columns 17–25 of the same record (builtin_agv.rs). */
export function agv(run: (data: Float64Array) => void, def: PartDefinition, p: PartContext['params']) {
  const data = new Float64Array(32)
  const rows = p.waypoints as number[][]
  const route = rows.length ? rows : def.params!.waypoints!.default as number[][]
  data[12] = p.driveSpeed as number
  data[13] = p.turnSpeed as number
  data[14] = p.liftSpeed as number
  data[15] = p.maxLiftHeight as number
  data[16] = p.reverseRange as number
  // Seed before restoring a checkpoint so the first tick keeps the accepted target.
  waypoint(data, 17, route[0]!)

  const tick = (ctx: PartContext) => {
    data[0] = ctx.dt
    data[1] = ctx.position.x
    data[2] = ctx.position.z
    data[3] = ctx.forward.x
    data[4] = ctx.forward.z
    data[5] = Number(ctx.readTag(p.forkTag as string))
    const execute = p.executeTag as string
    const row = ctx.rising(execute) ? route[Math.round(ctx.readNumber(p.commandTag as string))] : undefined
    data[6] = Number(ctx.readTag(execute))
    data[7] = Number(!!row)
    if (row) waypoint(data, 8, row)
    run(data)

    ctx.joints.lift = data[24]!
    ctx.joints.piston = data[31]!
    ctx.grips.gripper = data[25] !== 0
    ctx.drive(data[26]!, data[27]!)
    const wheel = data[23]!
    ctx.joints.wheelLF = wheel
    ctx.joints.wheelRF = wheel
    ctx.joints.wheelLR = wheel
    ctx.joints.wheelRR = wheel
    ctx.lamps.beacon = data[28] !== 0
    if (data[29]) ctx.again()
    if (p.doneTag) ctx.writeTag(p.doneTag as string, data[30] !== 0)
  }
  return { tick, state: data }
}
