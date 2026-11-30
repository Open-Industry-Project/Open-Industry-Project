// The colliders of carved cargo. A body that declares `cargo.carve` starts with its stock's box collider. Once its cut
// log (cargoCarve.ts) has had no new segment for CARVE_SETTLE_S, and nothing holds it, its collider is rebuilt as the
// boxes of the material that is left (core/carveCollider.ts). A later cut starts the wait again, and the next rebuild
// replays the whole log. Only bodies with cuts get one, and CargoRegistry swaps it in (reshapeCarved).

import type Jolt from 'jolt-physics'
import { CUT_STRIDE, CarveField, carveStockOf, emptyCarveRect } from '../core/carve'
import type { FrameCut } from '../core/carve'
import { carveColliderBoxes } from '../core/carveCollider'
import type { CargoShapeRef } from '../core/frame'
import { buildPartCargoShape } from './bodyFactory'
import type { CargoCuts } from './cargoCarve'
import type { JoltModule } from './worldTypes'

/** a body's cuts count as settled once no segment has come for this long (s): longer than a mill's tool change */
export const CARVE_SETTLE_S = 0.5

/** the collider a body was last given, and the log and the segment count it was built from */
interface Built {
  shape: Jolt.Shape | null
  log: number
  segs: number
}

export class CarvedColliders {
  private readonly built = new Map<number, Built>()
  private readonly quiet: FrameCut[] = []
  private readonly due: FrameCut[] = []
  private readonly settle: number

  constructor(
    private readonly J: JoltModule,
    hz: number,
  ) {
    this.settle = Math.max(1, Math.round(CARVE_SETTLE_S * hz))
  }

  /** the carved collider of body `id`, or undefined while it has its stock's */
  shapeOf(id: number): Jolt.Shape | undefined {
    return this.built.get(id)?.shape ?? undefined
  }

  /** the logs settled at `step` that have segments their body's collider was not built from */
  dueAt(cuts: CargoCuts, step: number): readonly FrameCut[] {
    const due = this.due
    due.length = 0
    for (const log of cuts.quietLogs(step, this.settle, this.quiet)) {
      const b = this.built.get(log.body)
      if (!b || b.log !== log.log || b.segs !== log.segs.length) due.push(log)
    }
    this.quiet.length = 0
    return due
  }

  /**
   * Build body `log.body`'s collider from its log, on the stock of cargo shape `ref`. Returns the collider it had for
   * the caller to release once the body has the new one (null for its stock's), or false when nothing changes: the
   * cuts left no material, or the shape is no stock. The new shape keeps a reference of its own here.
   */
  build(ref: CargoShapeRef, log: FrameCut): Jolt.Shape | null | false {
    const prev = this.built.get(log.body)
    const stock = carveStockOf(ref)
    const mark = (shape: Jolt.Shape | null): void => {
      this.built.set(log.body, { shape, log: log.log, segs: log.segs.length })
    }
    if (!stock) {
      mark(prev?.shape ?? null)
      return false
    }
    const field = new CarveField(stock)
    field.stampLog(log.segs, 0, Math.floor(log.segs.length / CUT_STRIDE), emptyCarveRect())
    const boxes = carveColliderBoxes(field)
    if (boxes.length === 0) {
      mark(prev?.shape ?? null)
      return false
    }
    const shape = buildPartCargoShape(this.J, boxes)
    shape.AddRef()
    mark(shape)
    return prev?.shape ?? null
  }

  /** a body left the world: its collider's reference goes with it */
  forget(id: number): void {
    this.built.get(id)?.shape?.Release()
    this.built.delete(id)
  }

  clear(): void {
    for (const b of this.built.values()) b.shape?.Release()
    this.built.clear()
  }
}
