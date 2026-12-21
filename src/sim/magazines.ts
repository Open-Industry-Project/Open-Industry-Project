// The rig resolves parent poses and product settings here. Rust steps one magazine
// per placement and writes each copy's position and grip command.
import { motionTrig } from '../core/motionTrig'
import { signalInstance } from '../core/signalModule'
import { rigInclineRad } from '../core/conveyor/conveyorBeds'
import { magazineStockKey } from '../core/parts/partPackage'
import type { MagazineOut, MagazineState, ParamRef, RigGeometry, RigMagazine } from '../core/parts/partPackage'
import { arrayInstanceDeltas, qApply, qMul, resolvedOffset, resolvedRef, rigWorldPoses } from '../core/rig/rigPose'
import type { PosableArraySpec, Quat, RigParams, SubPose } from '../core/rig/rigPose'

type V3 = [number, number, number]

interface MagazineRuntime {
  magazine_configure(startsFull: boolean, stock: number, speed: number, moveTime: number,
    travel: number, x: number, y: number, z: number): void
  magazine_request(): void
  magazine_settled(): number
  magazine_change(): number
  magazine_started(): number
  magazine_made(): number
  magazine_words(): number
  memory: { buffer: ArrayBuffer }
  magazine_places(n: number): number
  magazine_held(): number
  magazine_closed(): number
  magazine_positions(): number
  magazine_state(): number
  magazine_image(save: boolean): number
  magazine_restore(): number
  magazine_step(dt: number, simTime: number, occupied: boolean, loose: boolean): number
}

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
  /** how many of those no gripper holds: the ones an intake may take */
  loose(zone: string, product: string): number
  /** the part's joints as they stand (the host's feedback from the tick before), by name */
  joints(): Record<string, number>
  /** the poses the part's script has set this tick, by link */
  subPoses(): Record<string, SubPose>
  /** make one item of `product` with its centre at `position`, in the part's own frame, turned `yaw` about the
   *  vertical from the part's heading. False when the host takes no more this tick: the magazine asks again on the
   *  next */
  make(product: string, params: Record<string, number | boolean | string>, position: V3, yaw: number): boolean
}

function refValue(ref: ParamRef | undefined, params: RigParams, fallback: number): number {
  const value = ref && resolvedRef(ref, params)
  return value != null && Number.isFinite(value) ? value : fallback
}

/** One magazine link of one placed part. */
export class Magazine {
  readonly name: string
  readonly product: string
  private readonly runtime: MagazineRuntime
  private readonly held: Uint8Array
  private readonly closed: Uint8Array
  private readonly positions: Float64Array
  private readonly values: Float64Array
  private readonly decl: RigMagazine
  private readonly itemAt: V3
  private readonly quat: Quat
  private readonly productParams: Record<string, number | boolean | string>
  private readonly toPart: (p: V3, io: MagazineIo) => { position: V3; yaw: number }

  constructor(spec: PosableArraySpec & { magazine: RigMagazine }, params: RigParams, productParams: Record<string, number | boolean | string> = {}) {
    this.name = spec.name
    this.decl = spec.magazine
    this.productParams = productParams
    const picked = spec.magazine.partParam !== undefined ? params[spec.magazine.partParam] : undefined
    this.product = typeof picked === 'string' && picked ? picked : spec.magazine.part
    const quat: Quat = spec.quat ?? [0, 0, 0, 1]
    this.quat = quat
    const base = resolvedOffset(spec.offset ?? [0, 0, 0], spec.offsetParams, params)
    this.itemAt = spec.gripOffset ? qApply(quat, spec.gripOffset) : [0, 0, 0]
    const deltas = arrayInstanceDeltas(spec.array, params, undefined, spec.showParam)
    const n = deltas.length
    const places = new Float64Array(n * 3)
    deltas.forEach((delta, i) => {
      const t = qApply(quat, delta)
      for (let axis = 0; axis < 3; axis++) places[i * 3 + axis] = base[axis]! + t[axis]!
    })
    const stock = params[magazineStockKey(spec.name)]
    const { startsFull, speedParam, speed, moveTime, travelParam, travel, out } = this.decl
    const dir = qApply(quat, OUT_DIR[out ?? 'down'] ?? OUT_DIR.down)
    const runtime = this.runtime = signalInstance() as MagazineRuntime
    const ptr = runtime.magazine_places(n)
    new Float64Array(runtime.memory.buffer, ptr, places.length).set(places)
    runtime.magazine_configure(startsFull === true, typeof stock === 'number' && Number.isFinite(stock) ? stock : n,
      refValue(speedParam, params, speed ?? 0.3), moveTime ?? 0, refValue(travelParam, params, travel), ...dir)
    const { buffer } = runtime.memory
    this.held = new Uint8Array(buffer, runtime.magazine_held(), n)
    this.closed = new Uint8Array(buffer, runtime.magazine_closed(), n)
    this.positions = new Float64Array(buffer, runtime.magazine_positions(), n * 3)
    this.values = new Float64Array(buffer, runtime.magazine_state(), 8)

    // Reuse the rig tables while the joints and script poses change.
    const chain: RigGeometry | null = spec.chain && spec.chain.links.length > 0 ? { kind: 'rig', links: spec.chain.links, joints: spec.chain.joints, ...(spec.chain.inclineParam !== undefined ? { inclineParam: spec.chain.inclineParam } : {}), ...(spec.chain.maxInclineDeg !== undefined ? { maxInclineDeg: spec.chain.maxInclineDeg } : {}) } : null
    const inclineRad = chain ? rigInclineRad(chain, params) : 0
    const parent = chain ? chain.links[chain.links.length - 1]!.name : ''
    const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
    this.toPart = (p, io) => {
      const at = chain ? rigWorldPoses(chain, io.joints(), io.subPoses(), scale, params, inclineRad).get(parent) : undefined
      const s: V3 = [p[0] * scale, p[1] * scale, p[2] * scale]
      const t: V3 = at ? qApply(at.quat, s) : s
      // Project the item's +X onto the horizontal plane for its heading.
      const x = qApply(at ? qMul(at.quat, quat) : quat, [1, 0, 0])
      const yaw = Math.hypot(x[0], x[2]) > 1e-6 ? motionTrig.atan2(-x[2], x[0]) || 0 : 0
      return { position: at ? [at.pos[0] + t[0], at.pos[1] + t[1], at.pos[2] + t[2]] : [t[0], t[1], t[2]], yaw }
    }
  }

  request(): void { this.runtime.magazine_request() }

  capture(): (target: Magazine) => void {
    const runtime = this.runtime
    const data = new Float64Array(runtime.magazine_words())
    data.set(new Float64Array(runtime.memory.buffer, runtime.magazine_image(true), data.length))
    return target => {
      const fresh = target.runtime
      if (fresh.magazine_words() !== data.length) throw Error('Magazine size changed during restore')
      new Float64Array(fresh.memory.buffer, fresh.magazine_image(false), data.length).set(data)
      if (!fresh.magazine_restore()) throw Error('Invalid magazine checkpoint')
    }
  }

  get settled(): boolean { return !!this.runtime.magazine_settled() }

  /** Wake a reactive part once more to publish a changed count or flag. */
  takeChange(): boolean { return !!this.runtime.magazine_change() }

  private position(i: number): V3 {
    const p = this.positions, j = i * 3
    return [p[j]!, p[j + 1]!, p[j + 2]!]
  }

  state(): MagazineState {
    this.runtime.magazine_state()
    const s = this.values
    return {
      count: s[0]!,
      capacity: this.held.length,
      empty: !!s[1],
      full: !!s[2],
      blocked: !!s[3],
      busy: !!s[4],
      dispensed: s[5]!,
      front: s[6]! < 0 ? null : this.position(s[6]!),
      going: s[7]!,
    }
  }

  step(io: MagazineIo, dt: number, simTime = 0): void {
    const { runtime, held, closed, product, itemAt, decl } = this
    for (let i = 0; i < held.length; i++) held[i] = +io.held(i)
    const started = !!runtime.magazine_started()
    const occupied = started && decl.outlet !== undefined && io.zone(decl.outlet, product) > 0
    const loose = started && decl.intake !== undefined && io.loose(decl.intake, product) > 0
    let next = runtime.magazine_step(dt, simTime, occupied, loose)
    while (next >= 0) {
      const p = this.position(next)
      const where = this.toPart([p[0] + itemAt[0], p[1] + itemAt[1], p[2] + itemAt[2]], io)
      if (!io.make(product, this.productParams, where.position, where.yaw)) break
      next = runtime.magazine_made()
    }
    for (let i = 0; i < held.length; i++) {
      io.pose(i, this.position(i), this.quat)
      io.grip(i, !!closed[i])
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
