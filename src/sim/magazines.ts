// A part's magazines (core RigLink.magazine), run by the behavior host each tick after the part's own step. A
// magazine is a posable gripper array whose copies each hold one real item, so the item that comes out is the one
// that went in. This module is the bookkeeping: which copy holds which item, where each stands, and the dispense and
// intake sequences. It commands the copies through the same calls a behavior has (a sub-pose and a grip per copy),
// so the sim holds and moves the cargo as it does for any gripper, and a magazine under a link a joint moves rides
// that link with everything in it.
//
// A queue of copies. The copies holding an item form a queue, front first. Queue place j stands at the rest place of
// copy j; the front is the next one out. A copy not in the queue is parked out of the way, gripping nothing.
//
//   start     every copy closes at its rest place (where the authored stock stands). Once the grips have had time
//             to report, a magazine that starts full makes an item in every position that holds none, and gives the
//             grips time again. Then the ones holding an item join the queue in order and the rest park.
//   dispense  a request while the outlet is clear: the front item moves `travel` the way `out` says, its gripper
//             opens, and once it has had a moment to settle the copy parks. The others move up one place.
//   intake    an item of the stored product that has stood in the intake zone for a moment is taken in: a free copy
//             moves to the next free place, closes on it, and joins the queue at the back. A copy that finds nothing
//             to hold lets go and parks.
//   lost      an item lifted out by hand (its gripper reported holding it, then not) leaves the queue.
//
// Frames. A copy is posed in the frame of the link's parent, turned as the link is turned at rest: its places are
// the link's offset plus the row's steps turned by the link's rest rotation, and `out` is a direction of the link's
// own frame. An item made at the start is made in the part's frame: the place, carried through the rest pose of
// every link above this one, with this placed copy's params and scale.

import { magazineStockKey } from '../core/parts/partPackage'
import type { MagazineOut, MagazineState, ParamRef, RigMagazine } from '../core/parts/partPackage'
import { arrayInstanceDeltas, qApply, resolvedOffset } from '../core/rig/rigPose'
import type { PosableArraySpec, Quat, RigParams } from '../core/rig/rigPose'

type V3 = [number, number, number]

/** Where a copy that holds nothing stands: far under the part, out of every zone. */
const PARK: V3 = [0, -40, 0]
/** How long the grips get at the start to say what they hold, s. */
const START_SETTLE = 0.25
/** How long a released item gets to settle before its copy parks and the next request is taken, s. */
const RELEASE_DWELL = 0.25
/** How long an item stands in the intake zone before it is taken in (it may still be falling), s. */
const INTAKE_SETTLE = 0.3
/** How long a copy waits at the intake for its grip before it gives up, s. */
const INTAKE_GIVE_UP = 0.5

const DEFAULT_SPEED = 0.3

const OUT_DIR: Record<MagazineOut, V3> = {
  down: [0, -1, 0],
  xPlus: [1, 0, 0],
  xMinus: [-1, 0, 0],
  zPlus: [0, 0, 1],
  zMinus: [0, 0, -1],
}

/** What a magazine needs from its host each tick: the copies' grip feedback and commands, and the zone counts. */
export interface MagazineIo {
  /** copy `i` holds an item (the host's feedback from the tick before) */
  held(i: number): boolean
  /** put copy `i` at `position`, turned by `quat`, in the frame of the link's parent */
  pose(i: number, position: V3, quat: Quat): void
  /** close or open copy `i` */
  grip(i: number, on: boolean): void
  /** how many items of `product` stand in the zone link `zone` */
  zone(zone: string, product: string): number
  /** make one item of `product` with its centre at `position`, in the part's own frame. False when the host takes
   *  no more this tick: the magazine asks again on the next */
  make(product: string, params: Record<string, number | boolean | string>, position: V3): boolean
}

/** A param reference's value, or `fallback` when the param is not a number. */
function refValue(ref: ParamRef | undefined, params: RigParams, fallback: number): number {
  if (!ref) return fallback
  const v = params[ref.param]
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  let out = v
  if (ref.mulParam !== undefined) {
    const m = params[ref.mulParam]
    if (typeof m !== 'number' || !Number.isFinite(m)) return fallback
    out *= m
  }
  out = out * (ref.scale ?? 1) + (ref.add ?? 0)
  return Number.isFinite(out) ? out : fallback
}

function towards(at: V3, to: V3, maxDelta: number): V3 {
  const dx = to[0] - at[0], dy = to[1] - at[1], dz = to[2] - at[2]
  const d = Math.hypot(dx, dy, dz)
  if (d <= maxDelta || d < 1e-9) return [to[0], to[1], to[2]]
  const k = maxDelta / d
  return [at[0] + dx * k, at[1] + dy * k, at[2] + dz * k]
}

const same = (a: V3, b: V3): boolean => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(a[2] - b[2]) < 1e-6

/** One magazine link of one placed part. */
export class Magazine {
  readonly name: string
  /** the stored product: the package id an intake and the outlet check look for */
  readonly product: string
  private readonly decl: RigMagazine
  private readonly places: V3[]
  /** the link's rest rotation: every copy keeps it */
  private readonly quat: Quat
  private readonly outletAt: V3
  private readonly speed: number
  private readonly travel: number
  private readonly queue: number[] = [] // copy indices holding an item, front first
  private readonly at: V3[] = [] // per copy: where it stands now
  private readonly seen: boolean[] = [] // per copy: its grip has reported holding an item
  private started = false
  private startFor = 0
  /** the start: the grips report, then (a magazine that starts full) the missing items are made, then they are taken */
  private startPhase: 'report' | 'make' | 'take' = 'report'
  private toMake: number[] = []
  /** how many positions, from the first, a magazine that starts full starts with an item in */
  private readonly startWith: number
  private readonly productParams: Record<string, number | boolean | string>
  /** a place of the parent's frame, in the part's frame at rest */
  private readonly toPart: (p: V3) => V3
  private phase: 'idle' | 'out' | 'release' = 'idle'
  private wait = 0
  private pending = 0
  private dispensed = 0
  private taking = -1
  private takeFor = 0
  private intakeFor = 0
  private blocked = false
  /** the state a behavior was last given the chance to read, as one string ({@link takeChange}) */
  private told = ''

  constructor(spec: PosableArraySpec & { magazine: RigMagazine }, params: RigParams, productParams: Record<string, number | boolean | string> = {}) {
    this.name = spec.name
    this.decl = spec.magazine
    this.productParams = productParams
    const picked = spec.magazine.partParam !== undefined ? params[spec.magazine.partParam] : undefined
    this.product = typeof picked === 'string' && picked ? picked : spec.magazine.part
    const quat: Quat = spec.quat ?? [0, 0, 0, 1]
    this.quat = quat
    const base = resolvedOffset(spec.offset ?? [0, 0, 0], spec.offsetParams, params)
    const deltas = arrayInstanceDeltas(spec.array, params, undefined, spec.showParam)
    this.places = deltas.map((d): V3 => {
      const t = qApply(quat, d)
      return [base[0] + t[0], base[1] + t[1], base[2] + t[2]]
    })
    for (const p of this.places) {
      this.at.push([p[0], p[1], p[2]])
      this.seen.push(false)
    }
    const stock = params[magazineStockKey(spec.name)]
    this.startWith = typeof stock === 'number' && Number.isFinite(stock) ? Math.max(0, Math.min(this.places.length, Math.round(stock))) : this.places.length
    this.travel = Math.max(0, refValue(spec.magazine.travelParam, params, spec.magazine.travel))
    this.speed = Math.max(0.01, refValue(spec.magazine.speedParam, params, spec.magazine.speed ?? DEFAULT_SPEED))
    const dir = qApply(quat, OUT_DIR[spec.magazine.out ?? 'down'] ?? OUT_DIR.down)
    const first = this.places[0] ?? [0, 0, 0]
    this.outletAt = [first[0] + dir[0] * this.travel, first[1] + dir[1] * this.travel, first[2] + dir[2] * this.travel]
    // the rest pose of the links above, root first, with this copy's params; then the part's scale
    const above = (spec.ancestors ?? []).map((a) => ({ pos: resolvedOffset(a.offset, a.offsetParams, params), quat: a.quat ?? ([0, 0, 0, 1] as Quat) }))
    const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
    this.toPart = (p) => {
      let v: V3 = [p[0], p[1], p[2]]
      for (let i = above.length - 1; i >= 0; i--) {
        const t = qApply(above[i]!.quat, v)
        v = [above[i]!.pos[0] + t[0], above[i]!.pos[1] + t[1], above[i]!.pos[2] + t[2]]
      }
      return [v[0] * scale, v[1] * scale, v[2] * scale]
    }
  }

  /** Ask for one item. Requests are counted, up to one per position, and dropped while the magazine is empty. */
  request(): void {
    this.pending = Math.min(this.pending + 1, Math.max(1, this.places.length))
  }

  /** Nothing is moving or waiting: a part that is only called when its inputs change need not be called for this. */
  get settled(): boolean {
    if (!this.started || this.phase !== 'idle' || this.pending > 0 || this.taking >= 0 || this.intakeFor > 0 || this.wait > 0) return false
    for (let j = 0; j < this.queue.length; j++) if (!same(this.at[this.queue[j]!]!, this.places[j]!)) return false
    return true
  }

  /**
   * What `state()` says differs from what it said when this was last asked: the count, or a flag. A part that is
   * called only when its inputs change is called once more then, so the tags it writes from the state are current.
   */
  takeChange(): boolean {
    const now = `${this.queue.length}|${this.started}|${this.blocked}|${this.pending > 0 || this.phase !== 'idle'}|${this.dispensed}`
    if (now === this.told) return false
    this.told = now
    return true
  }

  state(): MagazineState {
    const count = this.queue.length
    const cap = this.places.length
    const front = count > 0 ? this.at[this.queue[0]!]! : null
    let going = 0
    if (front && this.phase !== 'idle' && this.travel > 1e-9) {
      const p0 = this.places[0]!
      going = Math.min(1, Math.hypot(front[0] - p0[0], front[1] - p0[1], front[2] - p0[2]) / this.travel)
    }
    return {
      count,
      capacity: cap,
      empty: this.started && count === 0,
      full: cap > 0 && count >= cap,
      blocked: this.blocked,
      busy: this.pending > 0 || this.phase !== 'idle',
      dispensed: this.dispensed,
      front: front ? [front[0], front[1], front[2]] : null,
      going,
    }
  }

  step(io: MagazineIo, dt: number): void {
    const n = this.places.length
    const { queue, at, seen, places, quat } = this
    if (n === 0) return
    const v = this.speed * dt

    if (!this.started) {
      // every copy closes at its rest place, then the ones that hold an item join the queue in order
      this.startFor += dt
      if (this.startPhase === 'report' && this.startFor >= START_SETTLE) {
        if (this.decl.startsFull) for (let i = 0; i < this.startWith; i++) if (!io.held(i)) this.toMake.push(i)
        this.startPhase = this.toMake.length > 0 ? 'make' : 'take'
        if (this.startPhase === 'make') this.startFor = 0
      }
      if (this.startPhase === 'make') {
        // as many as the host takes this tick, each at its position's rest place, where its copy is closed on it.
        // One the host does not take stays in the list for the next tick
        while (this.toMake.length > 0 && io.make(this.product, this.productParams, this.toPart(places[this.toMake[0]!]!))) this.toMake.shift()
        if (this.toMake.length === 0) {
          this.startPhase = 'take'
          this.startFor = 0
        }
      } else if (this.startPhase === 'take' && this.startFor >= START_SETTLE) {
        this.started = true
        for (let i = 0; i < n; i++) {
          if (io.held(i)) {
            queue.push(i)
            seen[i] = true
          } else at[i] = [PARK[0], PARK[1], PARK[2]]
        }
      }
      for (let i = 0; i < n; i++) {
        io.pose(i, at[i]!, quat)
        io.grip(i, true)
      }
      return
    }

    // an item lifted out by hand leaves the queue (its grip said it held one, and now says not)
    for (let j = queue.length - 1; j >= 0; j--) {
      const i = queue[j]!
      if (io.held(i)) seen[i] = true
      else if (seen[i] && !(j === 0 && this.phase === 'release')) {
        queue.splice(j, 1)
        seen[i] = false
        at[i] = [PARK[0], PARK[1], PARK[2]]
        if (j === 0 && this.phase === 'out') this.phase = 'idle'
      }
    }

    // the outlet: an item of the stored product standing in it holds the next one back
    this.blocked = this.decl.outlet !== undefined && this.phase === 'idle' && io.zone(this.decl.outlet, this.product) > 0

    if (this.wait > 0) this.wait -= dt
    else if (this.phase === 'idle') {
      if (this.pending > 0 && queue.length > 0 && !this.blocked) {
        this.pending--
        this.phase = 'out'
      } else if (queue.length === 0) this.pending = 0 // nothing to let out: the requests are dropped
    } else if (this.phase === 'out') {
      const front = queue[0]!
      at[front] = towards(at[front]!, this.outletAt, v)
      if (same(at[front], this.outletAt)) {
        this.phase = 'release'
        this.wait = RELEASE_DWELL
      }
    } else {
      const front = queue.shift()!
      seen[front] = false
      at[front] = [PARK[0], PARK[1], PARK[2]]
      this.dispensed++
      this.phase = 'idle'
    }

    // intake: an item of the product that has stood in the zone a moment, taken by a free copy, one at a time.
    // The zone covers the whole magazine, so the items held in it are taken off its count. While the front one
    // goes out it is in the zone for part of the way: the count says nothing then, and intake waits
    if (this.decl.intake !== undefined) {
      const room = queue.length + (this.taking >= 0 ? 1 : 0) < n
      const waiting = room && this.phase === 'idle' ? io.zone(this.decl.intake, this.product) - queue.length : 0
      this.intakeFor = waiting > 0 && this.taking < 0 ? this.intakeFor + dt : 0
      if (this.taking < 0 && this.intakeFor >= INTAKE_SETTLE) {
        this.taking = -1
        for (let i = 0; i < n; i++) {
          if (queue.indexOf(i) < 0) {
            this.taking = i
            break
          }
        }
        this.takeFor = 0
        if (this.taking >= 0) {
          const to = places[queue.length]!
          at[this.taking] = [to[0], to[1], to[2]]
        }
      } else if (this.taking >= 0) {
        this.takeFor += dt
        if (io.held(this.taking)) {
          queue.push(this.taking)
          seen[this.taking] = true
          this.taking = -1
          this.intakeFor = 0
        } else if (this.takeFor >= INTAKE_GIVE_UP) {
          at[this.taking] = [PARK[0], PARK[1], PARK[2]]
          this.taking = -1
          this.intakeFor = 0
        }
      }
    }

    // every item moves toward its place: the front one to the outlet while it goes out
    for (let j = 0; j < queue.length; j++) {
      const i = queue[j]!
      if (j === 0 && this.phase !== 'idle') continue
      at[i] = towards(at[i]!, places[j]!, v)
    }
    for (let i = 0; i < n; i++) {
      const inQueue = queue.indexOf(i) >= 0
      const letGo = this.phase === 'release' && queue[0] === i
      io.pose(i, inQueue || i === this.taking ? at[i]! : PARK, quat)
      io.grip(i, (inQueue && !letGo) || i === this.taking)
    }
  }
}

/** The magazines of a part instance, by link name, from the posable arrays its behavior is created with. */
export function buildMagazines(arraysJson: string | undefined, params: RigParams, settingsOf: (productParam: string) => Record<string, number | boolean | string> = () => ({})): Map<string, Magazine> {
  const out = new Map<string, Magazine>()
  if (!arraysJson) return out
  for (const a of JSON.parse(arraysJson) as PosableArraySpec[]) {
    if (!a.magazine || typeof a.magazine !== 'object') continue
    // the settings of the product a param picks go to the items the magazine makes
    const settings = a.magazine.partParam !== undefined && typeof params[a.magazine.partParam] === 'string' && params[a.magazine.partParam] ? settingsOf(a.magazine.partParam) : {}
    out.set(a.name, new Magazine(a as PosableArraySpec & { magazine: RigMagazine }, params, settings))
  }
  return out
}
