import type { SquashEdge } from '../core/rig/rigSquash'
import type { BoxFrame } from '../core/frame'
import type { BehaviorBus } from './behaviorBus'
import type { CargoRegistry } from './cargoRegistry'
import { CargoColumns } from './cargoColumns'
import type { RigPoseReader, RigPoseRequest } from './rigPoseReader'
import type { BehaviorRecord } from './worldTypes'

interface Signal {
  partId: string
  name: string
  squash?: boolean
}

export interface MotionRequests {
  /** A synchronous renderer may read solver storage directly. Consume
   * every column before advancing the world or reading again. */
  borrowUntilStep?: boolean
  links: readonly RigPoseRequest[]
  lamps: readonly Signal[]
  beams: readonly Signal[]
}

/** Each sample lasts until the next read, or the next step for a synchronous
 * reader. Missing moved rows mean all cargo poses must be read. */
export interface MotionSample extends Pick<BoxFrame, 'count' | 'simTime' | 'ids' | 'kinds' | 'halfExtents' | 'colors' | 'positions' | 'quats' | 'dressings' | 'deformations'> {
  moved?: Uint32Array
  /** When the layout changes, these leading rows keep their identity
   * and appearance. Pose changes still apply within this prefix. */
  stablePrefix?: number
  linkPoses: Float64Array
  changedLinks: Uint32Array
  /** False only if the lamp and beam columns repeat the previous read. */
  signalsChanged?: boolean
  lamps: Uint8Array
  squash?: readonly (SquashEdge | undefined)[]
  /** Positive infinity for a clear beam. */
  distances: Float64Array
}

type Cargo = Parameters<CargoColumns['read']>[0] & Pick<CargoRegistry, 'dressings' | 'parcels'>

function signalRows(requests: readonly Signal[]) {
  return requests.map(({ partId, name }) => ({ partId, name, record: undefined as BehaviorRecord | undefined }))
}

export class MotionReader {
  private readonly columns: CargoColumns
  private readonly lights: ReturnType<typeof signalRows>
  private readonly rays: ReturnType<typeof signalRows>
  private readonly lamps: Uint8Array
  private readonly distances: Float64Array
  private readonly squash?: (SquashEdge | undefined)[]
  private readonly edges: number[] = []
  private index?: ReturnType<BehaviorBus['partIndex']>

  constructor(requests: MotionRequests, private readonly rigs: RigPoseReader,
    private readonly cargo: Cargo, private readonly bus: Pick<BehaviorBus, 'partIndex' | 'behaviors'>,
    private readonly now: () => number) {
    this.columns = new CargoColumns(requests.borrowUntilStep === true)
    this.lights = signalRows(requests.lamps)
    this.rays = signalRows(requests.beams)
    this.lamps = new Uint8Array(this.lights.length)
    this.distances = new Float64Array(this.rays.length)
    requests.lamps.forEach((row, i) => { if (row.squash) this.edges.push(i) })
    if (this.edges.length) this.squash = Array(this.lights.length).fill(undefined)
  }

  private signals() {
    const index = this.bus.partIndex()
    let changed = index !== this.index
    if (index !== this.index) {
      for (const row of [...this.lights, ...this.rays]) {
        row.record = index.byId.get(row.partId)
        if (!row.record) throw Error('Missing signal owner ' + row.partId)
        if (!index.unique && this.bus.behaviors.some(b => b.partId === row.partId && b !== row.record))
          throw Error('Ambiguous signal owner ' + row.partId)
      }
      this.index = index
    }
    for (let i = 0; i < this.lights.length; i++) {
      const r = this.lights[i]!
      const value = r.record!.lamps?.[r.name] === true ? 1 : 0
      if (this.lamps[i] !== value) changed = true
      this.lamps[i] = value
    }
    if (this.squash) for (const i of this.edges) {
      const row = this.lights[i]!
      this.squash[i] = row.record!.squash?.[row.name]
    }
    for (let i = 0; i < this.rays.length; i++) {
      const r = this.rays[i]!
      const hit = r.record!.beamHits?.[r.name]
      const distance = hit?.hit ? hit.distance : Infinity
      if (this.distances[i] !== distance) changed = true
      this.distances[i] = distance
    }
    return changed
  }

  /** Each reader tracks its own changes independently of publication and recording. */
  read(): MotionSample {
    const simTime = this.now()
    const c = this.cargo
    const signalsChanged = this.signals()
    const changedLinks = this.rigs.read()
    const dressings = c.dressings.snapshot()
    const poses = this.columns.read(c, simTime)
    const deformations = c.parcels.active
      ? this.columns.borrow ? c.parcels.borrow() : c.parcels.takeFrame()
      : undefined
    // The first surface read may grow the heap after the pose views were taken.
    if (deformations && !poses.positions.byteLength) Object.assign(poses, c.motionColumns())
    return { ...poses, deformations, dressings, changedLinks,
      linkPoses: this.rigs.poses, signalsChanged, lamps: this.lamps, squash: this.squash, distances: this.distances }
  }
}
