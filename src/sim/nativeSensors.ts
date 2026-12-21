import type { FrameBeamHit } from '../core/frame'
import type { CargoPiece } from '../core/cargoBody'
import { writePieces } from '../core/beamCast'
import type { CargoRegistry } from './cargoRegistry'
import { finishBeam, sameCargoReading, type BeamEmitter, type ZoneBox } from './cargoSensing'
import type { BehaviorRecord, LiveBox, RigInstance } from './worldTypes'
import type { PilotCapsule } from './pilotCapsule'

const stride = 9
/** The ray outputs and wake list share the lifetime of one world.
 * No heap view is published to the editor or kept by a part. */
export class NativeSensors {
  private readonly index = new Map<BeamEmitter, number>()
  readonly woken = new Set<BehaviorRecord>()
  private sleeping: (BehaviorRecord | undefined)[] = []
  private readonly watchedHits = new Map<BehaviorRecord, { part: BehaviorRecord; at: number; box: LiveBox; hit: FrameBeamHit }>()
  private recast = false
  private layout = -1
  private revision = -1
  private geometry = -1
  private rayView?: Float64Array
  private blockedView?: Uint32Array
  private blockedLength = 0

  constructor(private readonly cargo: CargoRegistry, private readonly pilot: PilotCapsule) {}

  private table(field: number, length: number): Float64Array {
    const { module, world } = this.cargo.grid.system
    const address = module.sensor_buffer(world, field, length)
    return new Float64Array(module.memory.buffer, address, length)
  }

  // The solver retains the emitter inputs and writes the hits alongside
  // them. A heap growth detaches the view without discarding the table.
  private get rays(): Float64Array {
    if (!this.rayView?.byteLength) this.rayView = this.table(4, this.index.size * stride)
    return this.rayView
  }

  private get blocked(): Uint32Array {
    if (!this.blockedView?.byteLength) {
      const { module, world } = this.cargo.grid.system
      const ptr = module.sensor_buffer(world, 6, 0)
      this.blockedView = new Uint32Array(module.memory.buffer, ptr, this.blockedLength)
    }
    return this.blockedView
  }

  private write(e: BeamEmitter, at: number) {
    const rays = this.rays
    for (let i = 0; i < 3; i++) {
      rays[at+i] = e.origin[i]!
      rays[at+3+i] = e.dir[i]!
    }
    rays[at+6] = e.range
  }

  prepare(rev: number, groups: ReadonlyMap<string, BeamEmitter[]>, moved: readonly RigInstance[]) {
    // A soft surface can block a parked beam without any body pose changing.
    if (this.cargo.parcels.active) this.revision = -1
    if (rev !== this.geometry) {
      this.geometry = rev
      this.index.clear()
      for (const group of groups.values()) for (const e of group) this.index.set(e, this.index.size * stride)
      this.sleeping = new Array<BehaviorRecord | undefined>(this.index.size).fill(undefined)
      this.rayView = this.table(4, this.index.size * stride)
      this.blockedView = undefined
      this.revision = -1
      for (const [e, at] of this.index) this.write(e, at)
    } else {
      for (const rig of moved) {
        const group = rig.rec.partId && groups.get(rig.rec.partId)
        if (group) for (const e of group) {
          this.write(e, this.index.get(e)!)
          this.revision = -1
        }
      }
    }
  }

  private writeShapes(boxes: readonly LiveBox[]) {
    const offsets = new Map<readonly CargoPiece[], number>()
    let length = boxes.length * 4
    for (const b of boxes) {
      const pieces = b.soft ? undefined : b.pieces
      if (!pieces || offsets.has(pieces)) continue
      offsets.set(pieces, length)
      length += 1 + pieces.length * 10
    }
    const table = this.table(3, length)
    for (const [pieces, start] of offsets) {
      table[start] = pieces.length
      writePieces(table, start + 1, pieces)
    }
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]!
      table[i * 4] = b.hx
      table[i * 4 + 1] = b.hy
      table[i * 4 + 2] = b.hz
      const pieces = b.soft ? undefined : b.pieces
      // Negative values bind the actual deformable surface by body ID.
      table[i * 4 + 3] = b.soft ? -1 - b.key : pieces ? offsets.get(pieces)! : 0
    }
  }

  private refresh() {
    const cargo = this.cargo
    cargo.stepSnapshot()
    const boxes = cargo.boxes
    if (this.revision === cargo.changes.revision && this.layout === cargo.listRev) return
    cargo.ensureRowGrid()
    if (this.revision >= 0 && this.layout === cargo.listRev && cargo.changes.since(this.revision)?.length === 0) {
      this.revision = cargo.changes.revision
      return
    }
    if (this.layout !== cargo.listRev) {
      this.layout = cargo.listRev
      this.writeShapes(boxes)
    }
    this.revision = cargo.changes.revision
    const { module, world } = cargo.grid.system
    this.blockedLength = module.sense(world, cargo.maxRowRadius)
    this.recast = true
    this.blockedView = undefined
  }

  begin(pilot: boolean, wake: (b: BehaviorRecord) => void) {
    this.woken.clear()
    if (pilot) this.invalidate(wake)
    if (!this.index.size) return
    this.refresh()
    this.wakeChangedHits(wake)
    if (!this.recast) return
    this.recast = false
    const blocked = this.blocked
    for (let i = 1; i <= blocked[0]!; i++) {
      const b = this.sleeping[blocked[i]!]
      if (b) {
        this.woken.add(b)
        wake(b)
      }
    }
  }

  // The row can be reused by a different carton at the same distance. Marks can
  // also change without any motion. A unit has its own merged set of marks.
  private sameHit(b: BehaviorRecord, at: number): boolean {
    const rays = this.rays
    const row = rays[at + 7]!
    if (row < 0) return false
    const box = this.cargo.boxes[row]!
    const was = b.beamList![0]!
    return !box.unit && box === b.beamBoxes?.[b.sense!.emitters![0]!.name] &&
      sameCargoReading(was, box, rays[at + 8]!, box.marks)
  }

  blockedAgain(b: BehaviorRecord): boolean {
    const group = b.sense!.emitters!
    if (this.pilot.body || group.length !== 1 || group[0]!.link !== undefined) return false
    this.refresh()
    return this.sameHit(b, this.index.get(group[0]!)!)
  }

  wakeChangedHits(wake: (b: BehaviorRecord) => void) {
    if (!this.watchedHits.size) return
    const rays = this.rays
    const boxes = this.cargo.boxes
    for (const { part: b, at, box, hit } of this.watchedHits.values()) {
      if (box === boxes[rays[at + 7]!] && !box.unit && sameCargoReading(hit, box, rays[at + 8]!, box.marks)) continue
      this.woken.add(b)
      wake(b)
    }
  }

  watch(b: BehaviorRecord) {
    if (this.pilot.body) return false
    if (!b.beamsClear) {
      const emitter = b.sense!.emitters![0]!
      const box = b.beamBoxes?.[emitter.name]
      if (!box) return false
      this.watchedHits.set(b, { part: b, at: this.index.get(emitter)!, box, hit: b.beamList![0]! })
      return true
    }
    for (const e of b.sense!.emitters!) this.sleeping[this.index.get(e)! / stride] = b
    return true
  }

  forget(b: BehaviorRecord) {
    if (this.watchedHits.delete(b)) return
    for (const e of b.sense!.emitters!) this.sleeping[this.index.get(e)! / stride] = undefined
  }

  clear() {
    this.woken.clear()
    this.watchedHits.clear()
    this.sleeping.fill(undefined)
  }
  invalidate(wake: (b: BehaviorRecord) => void) {
    for (const b of this.watchedHits.keys()) wake(b)
    for (const b of this.sleeping) if (b) wake(b)
  }

  clearAgain(group: readonly BeamEmitter[], previous?: readonly FrameBeamHit[]) {
    if (this.pilot.body || previous?.length !== group.length) return false
    this.refresh()
    for (let i = 0; i < group.length; i++) {
      const e = group[i]!
      if (previous[i]!.distance !== e.range || this.rays[this.index.get(e)! + 7] !== -1) return false
    }
    return true
  }

  cast(e: BeamEmitter, hit: { box: LiveBox | null }, prev?: FrameBeamHit) {
    this.refresh()
    const at = this.index.get(e)!
    const rays = this.rays
    const i = rays[at+7]!
    return finishBeam(e.origin, e.dir, e.range, i < 0 ? null : this.cargo.boxes[i]!, rays[at+8]!, this.pilot.body, hit, prev)
  }

  /** The caller has updated the grid. Hits stay in its scratch rows until the next query. */
  zoneRows(z: ZoneBox, ex: number, ez: number): number {
    const zone = this.table(5, 10)
    zone[0] = z.cx
    zone[1] = z.cy
    zone[2] = z.cz
    zone[3] = z.hx
    zone[4] = z.hy
    zone[5] = z.hz
    zone[6] = z.cos
    zone[7] = z.sin
    zone[8] = ex
    zone[9] = ez
    this.cargo.ensureRowGrid()
    const { module, world } = this.cargo.grid.system
    return module.zone(world, Number(!!z.inv))
  }
}
