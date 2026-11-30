// ctx.cut: the cut logs of carvable cargo (core/carve.ts). A tool's tip is taken from the rig link it is on, swept
// from where the same call left it last tick, and every carvable body the sweep reaches gets the segment in its own
// frame. The logs are run state on the bodies: CargoRegistry drops one with its body, and the frame carries them to
// the view (BoxFrame.cuts), which draws the cuts. Once a log has been quiet a while, the registry rebuilds the body's
// collider from it (carvedColliders.ts).

import type { WrapBody } from '../core/cargoWrap'
import { CUT_STRIDE, carveStockOf, cutReaches } from '../core/carve'
import type { CarveStock, FrameCut } from '../core/carve'
import type { CargoShapeRef } from '../core/frame'
import { POSE_STRIDE, qApply, qConjugate, rigLinkIndex } from '../core/rig/rigPose'
import type { Vec3 } from '../core/rig/rigPose'
import type { BehaviorRecord, LiveBox, RigInstance } from './worldTypes'

/** one ctx.cut call as the host applies it (embeddedBehavior.ts CargoOp 'cut') */
export interface CutRequest {
  link: string
  tip: [number, number, number]
  radius: number
  site: number
}

/** a log the registry holds: its segments grow in place, and `grewAt` is the step they last grew on */
interface LiveCut extends FrameCut {
  segs: number[]
  grewAt: number
}

/**
 * where a call site's tip was on which step: in each body's own frame, by body id. A body the tip is cut on moves (a
 * blank clamped to a mill's table), so the sweep runs from where the tip was on the body, not where it was in the world.
 */
interface LastTip {
  step: number
  link: string
  local: Map<number, Vec3>
}

export class CargoCuts {
  /** each carved body's log, by its frame id */
  private readonly logs = new Map<number, LiveCut>()
  private nextLog = 1
  /** the tip each call site of a part left last, by site (CutRequest.site) */
  private readonly lastTips = new WeakMap<BehaviorRecord, Map<number, LastTip>>()

  /** the logs, for the frame; undefined when nothing is cut */
  frameCuts(): FrameCut[] | undefined {
    if (this.logs.size === 0) return undefined
    return [...this.logs.values()]
  }

  /** the log of body `id`, if it has been cut */
  logOf(id: number): FrameCut | undefined {
    return this.logs.get(id)
  }

  /** fill `out` with the logs that have had no new segment for at least `quiet` steps before `step` */
  quietLogs(step: number, quiet: number, out: FrameCut[]): FrameCut[] {
    out.length = 0
    for (const log of this.logs.values()) if (step - log.grewAt >= quiet) out.push(log)
    return out
  }

  /** a body left the world: its cuts go with it */
  forget(id: number): void {
    this.logs.delete(id)
  }

  clear(): void {
    this.logs.clear()
  }

  /**
   * Apply one ctx.cut of part `b` on step `step`: sweep the tip from the same call's last tip (when that was the
   * previous step, on the same link) to this one, and log the segment on every carvable body it reaches.
   */
  cut(
    b: BehaviorRecord,
    req: CutRequest,
    step: number,
    rigs: readonly RigInstance[],
    boxes: readonly LiveBox[],
    bodies: readonly WrapBody[],
    refs: ReadonlyMap<string, CargoShapeRef>,
  ): void {
    const rig = rigs.find((r) => r.rec === b)
    const li = rig?.poseBuf ? rigLinkIndex(rig.geo).get(req.link) : undefined
    if (!rig?.poseBuf || li === undefined) return
    const o = li * POSE_STRIDE
    const p = rig.poseBuf
    const d = qApply([p[o + 3]!, p[o + 4]!, p[o + 5]!, p[o + 6]!], req.tip)
    const now: Vec3 = [p[o]! + d[0], p[o + 1]! + d[1], p[o + 2]! + d[2]]
    let sites = this.lastTips.get(b)
    if (!sites) this.lastTips.set(b, (sites = new Map()))
    const last = sites.get(req.site)
    const prev = last && last.step === step - 1 && last.link === req.link ? last.local : undefined
    const local = new Map<number, Vec3>()
    sites.set(req.site, { step, link: req.link, local })
    const r = req.radius
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i]!
      const ref = box.shapeKey ? refs.get(box.shapeKey) : undefined
      const stock = ref ? carveStockOf(ref) : null
      const body = bodies[i]
      if (!stock || !body) continue
      const inv = qConjugate(body.quat)
      const c = qApply(inv, [now[0] - body.pos[0], now[1] - body.pos[1], now[2] - body.pos[2]])
      local.set(box.id, c)
      this.logSegment(box.id, stock, prev?.get(box.id) ?? c, c, r, step)
    }
  }

  /** log the sweep from `a` to `c` (body-local) on body `id` when it reaches the stock */
  private logSegment(id: number, stock: CarveStock, a: Vec3, c: Vec3, r: number, step: number): void {
    // a cheap reject first: the stock's bounding sphere round the body's origin
    const reach = Math.hypot(Math.max(-stock.min[0], stock.max[0]), Math.max(-stock.min[1], stock.max[1]), Math.max(-stock.min[2], stock.max[2])) + r
    if (segmentPointDistance(a, c, [0, 0, 0]) > reach) return
    if (!cutReaches(stock, a[0], a[1], a[2], c[0], c[1], c[2], r)) return
    let log = this.logs.get(id)
    if (!log) this.logs.set(id, (log = { body: id, log: this.nextLog++, segs: [], grewAt: step }))
    const s = log.segs
    // the tool standing still over the same spot adds nothing a segment already there did not cut
    const n = s.length
    if (n >= CUT_STRIDE && s[n - 4] === a[0] && s[n - 3] === a[1] && s[n - 2] === a[2] && a[0] === c[0] && a[1] === c[1] && a[2] === c[2] && s[n - 1] === r) return
    s.push(a[0], a[1], a[2], c[0], c[1], c[2], r)
    log.grewAt = step
  }
}

function segmentPointDistance(a: Vec3, b: Vec3, p: Vec3): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2]
  const len2 = dx * dx + dy * dy + dz * dz
  let t = len2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy + (p[2] - a[2]) * dz) / len2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1], a[2] + t * dz - p[2])
}
