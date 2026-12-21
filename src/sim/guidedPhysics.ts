import type { ProjectJSON } from '../core/project/project'
import { beltEngine, type BeltSelection, type BeltSolver } from './beltEngine'
import { beltLibrary, projectSpec } from './beltProject'
import { CASE_WORDS, guidedLayout, JOIN_WORDS, LANE_WORDS, QUIET_TIME, STOP_WORDS, type GuidedLayout } from './guidedLayout'
import { compactOrder, type CaseOrder } from './guidedOrder'
import type { StopMotion } from './beltStops'
import type { ProjectFactory } from './projectPhysics'
import { hashBytes } from '../core/replayState'
import { guidedBytes } from './oipGuided.generated'

interface Kernel {
  memory: Pick<WebAssembly.Memory, 'buffer' | 'grow'>
  guided_base(lanes: number): number
  guided_edit(lanes: number, bodies: number, count: number, action: number, arg: number): number
  guided_step(words: number, lanes: number, segments: number, eyes: number, count: number, dt: number, joins: number, outlets: number, mode: number): number
}

// guided_step returns a positive row on failure, -1 for an invalid
// image, and this value for a step that can repeat without work.
export const GUIDED_SETTLED = -2
const HANDOFF = 8
const APPEND = 0, COMPACT = 1, RELEASE = 2, PIN = 3

/** The previous world pose remains valid when a step leaves the supported domain. */
export class GuidedExit extends Error {}

let compiled: WebAssembly.Module | undefined
export function guidedKernel(): Kernel {
  compiled ??= new WebAssembly.Module(Uint8Array.from(atob(guidedBytes), c => c.charCodeAt(0)))
  return new WebAssembly.Instance(compiled).exports as unknown as Kernel
}

/** Lane, sensor and outlet tables precede the live cases. Candidate
 * rows and pose output follow. A spawn can reuse that space after
 * all readers have consumed the previous step. */
export class GuidedSolver implements BeltSolver {
  readonly backend = 'guided'
  private readonly base: number
  private readonly dt: number
  private data: Float64Array
  private order?: CaseOrder
  private count = 0
  private settled = false
  private digest?: number
  private mixed = false
  private resized = false
  private plan?: { key: object; lanes: Uint8Array; rows: number[]; eyes: number[] }
  selection?: BeltSelection
  positions: Float32Array = new Float32Array(0)
  quats: Float32Array = new Float32Array(0)

  constructor(private readonly layout: GuidedLayout, private readonly hz: number, private readonly kernel = guidedKernel(),
    private readonly allowHandoff = false) {
    this.order = layout.order
    this.dt = 1 / hz
    this.base = kernel.guided_base(layout.feeds.length)
    this.data = this.image(0)
    this.data.set(layout.initial)
  }

  private image(count: number) {
    const { memory } = this.kernel
    const words = this.layout.bodies + CASE_WORDS * count + (this.layout.outlets ? count + 1 : 0) +
      2 * (this.order?.poses.length ?? 0)
    const offset = this.base + words * 8
    const end = offset + count * 28 + this.layout.feeds.length
    const bytes = this.allowHandoff ? Math.ceil(end / 8) * 8 + count * CASE_WORDS * 8 : end
    if (bytes > memory.buffer.byteLength) memory.grow(Math.ceil((bytes - memory.buffer.byteLength) / 65536))
    this.positions = new Float32Array(memory.buffer, offset, count * 3)
    this.quats = new Float32Array(memory.buffer, offset + count * 12, count * 4)
    return new Float64Array(memory.buffer, this.base, words)
  }

  private wake(lane?: number) {
    this.settled = false
    this.digest = undefined
    if (lane !== undefined) {
      this.resized = true
      if (this.plan?.lanes[lane]) return
    }
    this.plan = undefined
    this.selection = undefined
  }

  get lanes() { return this.layout.placements }

  private publishOrder() {
    if (!this.order) return
    const { poses, rows } = this.order
    const start = this.data.length - poses.length * 2
    this.data.set(poses, start)
    this.data.set(rows, start + poses.length)
  }

  private row(slot: number) {
    return this.layout.bodies + (this.order?.rows[slot] ?? slot) * CASE_WORDS
  }

  get outletRows() {
    if (!this.layout.outlets) return
    const at = this.layout.bodies + CASE_WORDS * this.count
    const rows = this.data.subarray(at + 1, at + 1 + this.data[at]!)
    if (this.order && rows.length > 1) rows.sort()
    return rows
  }

  // The prefix is private to the solver. Include it in checkpoints but
  // exclude it from replay hashes since cases already encode each queue.
  private tails() {
    const lanes = this.layout.feeds.length
    return new Float64Array(this.data.buffer, this.base - lanes * 8, lanes)
  }

  private commands(count: number, words: number) {
    const offset = this.base + (this.layout.bodies + count * CASE_WORDS) * 8
    return new Float64Array(this.data.buffer, offset, words)
  }

  private edit(count: number, action: number, arg: number) {
    const result = this.kernel.guided_edit(this.layout.feeds.length, this.layout.bodies, count, action, arg)
    if (result < 0) throw Error('Invalid guided queue edit')
    return result
  }

  compact(removed: Uint32Array) {
    if (this.order) this.wake()
    if (this.plan) this.plan.rows.length = 0
    const flags = this.commands(this.count, this.count)
    if (!this.plan && !this.order && removed.length >= this.count) {
      this.wake()
      this.resized = true
      flags.set(removed.subarray(0, this.count))
    } else {
      let kept = 0
      for (let i = 0; i < this.count; i++) {
        const lane = this.data[this.layout.bodies + i * CASE_WORDS]!
        flags[i] = removed[this.order?.poses[i] ?? i] ?? 0
        if (flags[i]) this.wake(lane)
        else {
          if (this.plan?.lanes[lane]) this.plan.rows.push(kept)
          kept++
        }
      }
    }
    this.count = this.edit(this.count, COMPACT, 0)
    if (this.order) this.order = compactOrder(this.order, removed)
    this.data = this.image(this.count)
  }

  /** A new spawn can replace the output region, so copy both poses and
   * the lane image. Contact scratch is rebuilt on the next step. */
  capture() {
    const { layout, hz, count, order } = this
    const allowHandoff = this.allowHandoff
    const data = this.data.slice(), tails = this.tails().slice()
    const positions = this.positions.slice(), quats = this.quats.slice()
    return () => {
      const fresh = new GuidedSolver(layout, hz, guidedKernel(), allowHandoff)
      fresh.order = order
      fresh.count = count
      fresh.data = fresh.image(count)
      fresh.data.set(data)
      fresh.tails().set(tails)
      fresh.positions.set(positions)
      fresh.quats.set(quats)
      return fresh
    }
  }

  stateHash() {
    if (this.digest !== undefined) return this.digest
    // The outlet index and candidate list can be rebuilt from the
    // layout and poses. Hash only the original lane image and cases.
    const { buffer, byteOffset } = this.data
    const { bounds, bodies } = this.layout
    let hash = hashBytes(new Uint8Array(buffer, byteOffset, bounds * 8))
    if (this.order) hash = hashBytes(new Uint8Array(this.order.poses.buffer), hash)
    this.digest = hashBytes(new Uint8Array(buffer, byteOffset + bodies * 8, this.count * CASE_WORDS * 8), hash)
    return this.digest
  }

  spawn(feed: number, slot: number) {
    this.append(slot, slot + 1, () => feed)
  }

  spawnMany(bodies: readonly { feed: number }[], first: number) {
    this.append(first, bodies.length, slot => bodies[slot]!.feed)
  }

  private append(first: number, end: number, feedAt: (slot: number) => number) {
    if (first !== this.count) throw Error('Guided queues require stable case slots')
    this.data = this.image(end)
    const releases = this.commands(end, 3 * (end - first))
    let at = 0
    for (let slot = first; slot < end; slot++) {
      const target = this.order?.poses[slot]
      const { y, s, lane } = this.layout.placements[target === undefined ? feedAt(slot) : this.layout.spawnCount + target]!
      this.wake(lane)
      this.plan?.rows.push(slot)
      releases[at++] = lane
      releases[at++] = s
      releases[at++] = y
    }
    this.count = this.edit(end, APPEND, end - first)
  }

  /** Prime beams and outlets for the first scan without advancing time. */
  sample(): void {
    const { feeds, segments, eyes, joinCount, outlets } = this.layout
    this.publishOrder()
    const status = this.kernel.guided_step(this.data.length, feeds.length, segments, eyes, this.count, this.dt, joinCount, outlets, 3)
    if (status !== GUIDED_SETTLED && status !== 0) throw Error('Invalid initial conveyor image')
  }

  private moveStops(motion?: StopMotion) {
    if (!motion) throw Error('Missing blade positions')
    let at = this.layout.stopRows
    for (const { lane, index, y } of this.layout.stops) {
      const before = motion.previous[index]!, after = motion.positions[index]!
      this.data[at + 1] = y + before
      this.data[at + 5] = (after - before) / this.dt
      if (before !== after) this.data[lane * LANE_WORDS + QUIET_TIME] = 0
      at += STOP_WORDS
    }
    return motion.changed
  }

  step(drives: Float64Array, bodies?: readonly { id: number }[], drivesChanged = true, stops?: StopMotion) {
    if (this.layout.stops.length && this.moveStops(stops)) drivesChanged = true
    if (this.settled && !drivesChanged) return false
    this.digest = undefined
    const { feeds, segments, eyes } = this.layout
    let joint = this.layout.junctions, powered = 0
    if (drivesChanged) for (let i = 0; i < feeds.length; i++) {
      const at = i * LANE_WORDS
      const feed = feeds[i]!
      const speed = drives[feed.lane]! * feed.sign
      let running = speed !== 0
      if (speed !== this.data[at + 10]) {
        this.data[at + 10] = speed
        this.data[at + QUIET_TIME] = 0
      }
      for (const join of feed.joins) {
        const speed = drives[join.lane]! * join.sign
        if (speed) running = true
        if (speed !== this.data[joint + 2]) {
          this.data[joint + 2] = speed
          this.data[at + QUIET_TIME] = 0
        }
        joint += JOIN_WORDS
      }
      if (running) powered++
    }
    if (drivesChanged) {
      this.plan = undefined
      // On 1,024 lanes the full pass was faster above 75% utilization.
      this.mixed = powered > 0 && powered * 4 <= feeds.length * 3
    }
    // Measure a mixed line once. Subsequent calls can reuse the parked
    // lanes until an edit, a drive update or a change in cargo layout.
    this.selection = this.plan
    const mode = this.plan ? (this.resized ? 0 : 2) : this.mixed ? 1 : 0
    if (this.order && this.resized) this.publishOrder()
    const result = this.kernel.guided_step(this.data.length, feeds.length, segments, eyes, this.count, this.dt,
      this.layout.joinCount, this.layout.outlets, this.allowHandoff ? mode | HANDOFF : mode)
    // Contact scratch space can grow while a lane is backed up.
    if (this.data.buffer !== this.kernel.memory.buffer) this.data = this.image(this.count)
    this.settled = result === GUIDED_SETTLED
    if (result < 0 && !this.settled) throw Error('Invalid guided physics image')
    if (result > 0) {
      if (this.allowHandoff) return null
      const outside = result > this.count
      const id = outside ? result - this.count : result
      const feed = this.data[this.layout.bodies + (id - 1) * CASE_WORDS]!
      if (outside) throw new GuidedExit('Guided cargo ' + (bodies?.[this.order?.poses[id - 1] ?? id - 1]?.id ?? id) + ' from ' + feeds[feed]!.id + ' reached a building or the floor edge.')
      throw new GuidedExit('Guided physics cannot add overlapping boxes at occupied feed ' + feeds[feed]!.id)
    }
    // Rebuild all packed poses and target indices after compaction. If
    // every edit was on an active lane, the parked IDs are unchanged.
    if (this.resized && this.plan) this.flags().set(this.plan.lanes)
    this.resized = false
    if (mode === 1 && !this.settled) this.plan = this.activeRows()
    return true
  }

  private flags() {
    return new Uint8Array(this.data.buffer, this.quats.byteOffset + this.quats.byteLength, this.layout.feeds.length)
  }

  private activeRows() {
    const { shared, eyeLane } = this.layout
    const flags = this.flags()
    for (const lane of shared) flags[lane] = 1
    const rows: number[] = []
    for (let i = 0; i < this.count; i++) {
      if (flags[this.data[this.row(i)]!]) rows.push(i)
    }
    if (rows.length === this.count) return
    const eyes: number[] = []
    for (let i = 0; i < eyeLane.length; i++) if (flags[eyeLane[i]!]) eyes.push(i)
    return { key: {}, lanes: flags.slice(), rows, eyes }
  }

  pin(slot: number, on: boolean) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.count) return false
    this.edit(this.count, on ? PIN : RELEASE, this.order?.rows[slot] ?? slot)
    this.wake()
    return true
  }

  deck(slot: number) {
    const at = this.row(slot)
    if (!this.data[at + 7]) return -1
    const feed = this.layout.feeds[this.data[at]!]!
    let lane = feed.lane
    for (const join of feed.joins) {
      if (this.data[at + 3]! < join.at) break
      lane = join.lane
    }
    return lane
  }

  /** The plane of a lane rotates with the belt, including when it runs toward -X. */
  writeVelocity(index: number, linear: [number, number, number], angular: typeof linear): void {
    const data = this.data
    const row = this.row(index)
    const lane = data[row]! * LANE_WORDS
    const dx = data[lane + 2]!, dz = data[lane + 3]!
    const speed = data[row + 5]!, spin = data[row + 10]!
    linear[0] = speed * dx
    linear[1] = data[row + 6]!
    linear[2] = speed * dz
    angular[0] = -spin * dz
    angular[1] = 0
    angular[2] = spin * dx
  }

  /** Axis-aligned motion in the lane table, resolved to world m/s on request. */
  velocities() {
    const out = new Float32Array(3 * this.count)
    const data = this.data
    for (let i = 0; i < this.count; i++) {
      const row = this.row(i)
      const axis = data[row]! * LANE_WORDS
      const speed = data[row + 5]!
      out[3 * i] = speed * data[axis + 2]!
      out[3 * i + 1] = data[row + 6]!
      out[3 * i + 2] = speed * data[axis + 3]!
    }
    return out
  }

  target(eye: number) { return this.data[this.layout.hits + 2 * eye + 1]! - 1 }
  distance(eye: number) { return this.data[this.layout.hits + 2 * eye]! }
}

export function guidedProject(project: Pick<ProjectJSON, 'scene' | 'packages'>): ProjectFactory {
  const library = beltLibrary(project)
  const spec = projectSpec(project, library)
  const layout = guidedLayout(spec)
  const create = beltEngine(spec, hz => new GuidedSolver(layout, hz))
  // Keep the compiled definitions with the recording even when the
  // editor stores its part library separately from the scene.
  const packages = [...library.values()]
  return (scene, options) => create({ ...scene, packages }, options)
}
