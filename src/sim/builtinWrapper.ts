import type { PartContext } from '../core/parts/partApi'

// Shared with engine/signals/src/builtin_wrapper.rs. Columns 20-28 are private cycle state.
const enum Col {
  Dt, Station, Driven, Enabled, Request, Eye,
  Rpm, LiftSpeed, Overlap, AutoWrap, BaseTurns, TopTurns,
  Angle, Lift, Join, FilmTop, Busy, Done, Beacon, ReadEye,
  Width = 29,
}

export function wrapper(run: (data: Float64Array) => void) {
  const d = new Float64Array(Col.Width)
  const film = {
    id: 'film', material: 'film', opacity: 0.42, upTo: 0,
    web: { link: 'carriage', offset: [-0.115, 0.03, 0] as [number, number, number], height: 0.5 },
  }
  let configured = false
  const tick = (ctx: PartContext) => {
    const p = ctx.params
    if (!configured) {
      d[Col.Rpm] = Number(p.rpm)
      d[Col.LiftSpeed] = Number(p.liftSpeed)
      d[Col.Overlap] = Number(p.overlap ?? 60)
      d[Col.AutoWrap] = Number(p.autoWrap)
      d[Col.BaseTurns] = Number(p.baseTurns)
      d[Col.TopTurns] = Number(p.topTurns)
      configured = true
    }
    const start = p.startTag as string
    const enable = p.enableTag as string
    const driven = ctx.tagDriven(start)
    const enabled = !ctx.tagDriven(enable) || ctx.readTag(enable) === true
    d[Col.Dt] = ctx.dt
    d[Col.Station] = ctx.zone('station')
    d[Col.Driven] = Number(driven)
    d[Col.Enabled] = Number(enabled)
    d[Col.Request] = Number(driven ? ctx.rising(start) : ctx.used())
    d[Col.Eye] = Number(enabled && d[Col.ReadEye] === 1 && ctx.sense('eye').hit)
    run(d)

    if (d[Col.Join]) {
      ctx.join('station')
      ctx.mark('station', 'wrapped', true)
    }
    if (d[Col.FilmTop]) {
      film.upTo = d[Col.FilmTop]!
      ctx.dress('station', film)
    }
    ctx.joints.arm = d[Col.Angle]!
    ctx.joints.lift = d[Col.Lift]!
    ctx.lamps.beacon = !!d[Col.Beacon]
    if (p.busyTag) ctx.writeTag(p.busyTag as string, !!d[Col.Busy])
    if (p.doneTag) ctx.writeTag(p.doneTag as string, !!d[Col.Done])
    if (p.inPositionTag) ctx.writeTag(p.inPositionTag as string, ctx.sense('inPos').hit)
  }
  return { tick, state: d }
}
