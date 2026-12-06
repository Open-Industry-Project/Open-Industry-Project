// ctx.gauge: measuring carved cargo. A gauge reads the material height of a carvable body (core/carve.ts) at plan
// points in the body's own frame, from the same heightfield the view draws: the body's cut log replayed onto its
// stock. The host answers a call after the tick that made it, and the part reads the answer on its next tick, as it
// reads a beam (embeddedBehavior.ts BehaviorInput.cargoReads).
//
// A log only grows, so each body's field is kept and stamped with the segments added since the last reading. The
// field is keyed by the log object, which goes when its body leaves the world (CargoCuts.forget), so nothing has
// to be dropped here.

import { CUT_STRIDE, CarveField, carveStockOf, emptyCarveRect } from '../core/carve'
import type { CarveStock, FrameCut } from '../core/carve'
import type { WrapBody } from '../core/cargoWrap'
import type { CargoShapeRef } from '../core/frame'
import type { CargoCuts } from './cargoCarve'
import { rowsInZone } from './cargoLoads'
import type { ZoneBox } from './cargoSensing'
import type { LiveBox } from './worldTypes'

/** one ctx.gauge answer: a height per point (m above the stock's bottom, null off its plan), or null for no body */
export type GaugeResult = (number | null)[] | null

/** a replayed field and how many segments of its log it holds */
interface Replay {
  field: CarveField
  segs: number
}

export class CargoGauges {
  private readonly replays = new WeakMap<FrameCut, Replay>()
  /** the uncut field of each stock, for bodies that have no log yet */
  private readonly fresh = new WeakMap<CarveStock, CarveField>()

  /** the field of a body with stock `stock` and cut log `log` (none when it is uncut), brought up to the log's end */
  fieldOf(stock: CarveStock, log: FrameCut | undefined): CarveField {
    if (!log) {
      let f = this.fresh.get(stock)
      if (!f) this.fresh.set(stock, (f = new CarveField(stock)))
      return f
    }
    let r = this.replays.get(log)
    // a stock that changed (its package was edited) starts the replay again
    if (!r || r.field.stock !== stock) this.replays.set(log, (r = { field: new CarveField(stock), segs: 0 }))
    const n = Math.floor(log.segs.length / CUT_STRIDE)
    if (n > r.segs) {
      r.field.stampLog(log.segs, r.segs, n, emptyCarveRect())
      r.segs = n
    }
    return r.field
  }

  /**
   * The answer to one ctx.gauge: the first carvable body whose centre is in zone `z` (of package `part` when it is
   * given), measured at each body-local plan point. Null when the zone holds no such body.
   */
  gauge(
    z: ZoneBox,
    points: readonly (readonly [number, number])[],
    part: string | undefined,
    boxes: readonly LiveBox[],
    bodies: readonly WrapBody[],
    refs: ReadonlyMap<string, CargoShapeRef>,
    cuts: CargoCuts,
  ): GaugeResult {
    for (const i of rowsInZone(z, bodies as WrapBody[])) {
      const box = boxes[i]
      if (!box || (part !== undefined && box.product !== part)) continue
      const ref = box.shapeKey ? refs.get(box.shapeKey) : undefined
      const stock = ref ? carveStockOf(ref) : null
      if (!stock) continue
      return heightsAt(this.fieldOf(stock, cuts.logOf(box.id)), points)
    }
    return null
  }
}

/** the field's height under each plan point (the cell it falls in), rounded to a hundredth of a millimetre */
export function heightsAt(f: CarveField, points: readonly (readonly [number, number])[]): (number | null)[] {
  return points.map(([x, z]) => {
    const i = Math.floor((x - f.x0) / f.cx)
    const k = Math.floor((z - f.z0) / f.cz)
    if (!(i >= 0 && i < f.nx && k >= 0 && k < f.nz)) return null
    return Math.round(f.h[k * f.nx + i]! * 1e5) / 1e5
  })
}
