import type { PartContext, PartDefinition, Servo } from '../core/parts/partApi'

const enum Request { Reset = 1, Move, Follow }

// Inputs 0..18, command IDs 19..21, controller state 22..26,
// fault, done, halt mask, servo request and three speed ratios.
export function gantry(run: (data: Float64Array) => void, def: PartDefinition) {
  const d = new Float64Array(34)
  d.fill(NaN, 22, 25)
  let axes: Servo[] | undefined
  let route: number[][]
  let actual: string[]
  const tick = (ctx: PartContext) => {
    const p = ctx.params
    if (!axes) {
      axes = [ctx.servos.x!, ctx.servos.y!, ctx.servos.z!]
      const rows = p.waypoints as number[][]
      route = rows.length ? rows : def.params!.waypoints!.default as number[][]
      actual = [p.actualXTag, p.actualYTag, p.actualZTag] as string[]
      d[1] = p.mode === 'follow' ? 2 : p.mode === 'position' ? 1 : 0
      d[8] = Number(p.frameLength)
      d[9] = Number(p.frameWidth)
      d[10] = Number(p.frameHeight)
      d[11] = Number(p.speed)
      d[12] = Number(p.accel)
    }
    const enable = p.enableTag as string, execute = p.executeTag as string
    d[0] = ctx.dt
    d[2] = Number(!ctx.tagDriven(enable) || ctx.readTag(enable))
    d[3] = +ctx.rising(execute)
    d[4] = +ctx.readTag(execute)
    if (d[1] === 0) {
      const row = d[3] ? route[Math.round(ctx.readNumber(p.commandTag as string))] : undefined
      if (row) d.set(row, 5)
      else d[5] = NaN
    } else {
      d[5] = ctx.readNumber(p.targetXTag as string)
      d[6] = ctx.readNumber(p.targetYTag as string)
      d[7] = ctx.readNumber(p.targetZTag as string)
    }
    for (const s of axes) s.power(!!d[2])
    for (;;) {
      d[16] = d[17] = d[18] = 0
      for (let i = 0; i < 3; i++) {
        const s = axes[i]!
        d[13+i] = s.position
        if (s.state === 'errorStop') d[16] |= 1 << i
        if (s.state === 'continuous') d[17] |= 1 << i
        if (s.done(d[19+i]!)) d[18] |= 1 << i
      }
      run(d)
      const request = d[30]
      if (!request) break
      if (request === Request.Reset || request === Request.Move) for (const s of axes) s.reset()
      if (request === Request.Reset) continue
      for (let i = 0; i < 3; i++) {
        const scale = d[31+i]!
        d[19+i] = request === Request.Move
          ? axes[i]!.moveAbsolute(d[5+i]!, { velocity: d[11]! * scale, accel: d[12]! * scale })
          : axes[i]!.follow(d[5+i]!)
      }
    }
    for (let i = 0; i < 3; i++) if (d[29]! & (1 << i)) axes[i]!.halt()
    const grip = p.gripperTag ? ctx.readTag(p.gripperTag as string) : p.vacuumOn === true
    ctx.grips.gripper = grip
    ctx.lamps.vacuumLamp = grip
    if (p.doneTag) ctx.writeTag(p.doneTag as string, !!d[28])
    if (p.faultTag) ctx.writeTag(p.faultTag as string, !!d[27])
    for (let i = 0; i < 3; i++) if (actual[i]) ctx.writeNumber(actual[i]!, axes[i]!.position)
  }
  return { tick, state: d }
}
