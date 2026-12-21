import { ConveyorState, type Interlocks } from './conveyorState'
import { SimulationPlan } from './simulationPlan'
import { SignalImage, type SignalValue } from '../core/signalImage'
import type { BoxFrame, ConveyorMotion } from '../core/frame'
import { conveyorMotion } from './driveOutput'
import { PartSignals } from './partSignals'
import { type LogicTags, signalNames } from './signalNames'
// The attached custom-part behaviors and the bus they talk over: the behavior records in attach order (the order
// tickBehaviors runs them in), the PLC->part tag table and output ownership, pending "use" clicks, and every
// conveying part's commanded speed (the spawner interlock's source). SimWorld owns one; its tickBehaviors drives
// the records through it each step.
import * as behavior from './embeddedBehavior'
import { TravelArena } from './travelCount'
import { PartSchedule } from './partSchedule'
import { flatRecEq } from './worldTypes'
import type { BehaviorRecord } from './worldTypes'
import type { TagChange } from '../core/live/tagChanges'
import { TagLog, type TagBatch } from './tagLog'

interface TagSlot {
  name: string
  value: number | boolean | string
}

/** Part ids that may have changed since the worker last published a frame. */
export interface PartFrameChanges {
  commands: Set<string>
  lamps: Set<string>
  tags: Set<string>
  beams: Set<string>
  speeds: Set<string>
}

export class BehaviorBus {
  // custom-part behavior scripts (src/sim/embeddedBehavior.ts) driving a deck's surface velocity each
  // tick. Each holds a mutable `linear` ConveyorEntry that the contact listener reads live. Attach order is run order.
  readonly behaviors: BehaviorRecord[] = []
  readonly inputs?: PartSignals
  readonly counters = new TravelArena()
  readonly schedule: PartSchedule
  readonly plan = new SimulationPlan()

  constructor(readonly mode: 'indexed' | 'reference' = 'indexed', private readonly seconds: () => number = () => 0) {
    this.conveyorSpeeds = mode === 'indexed' ? new ConveyorState() : new Map()
    if (mode === 'indexed') this.inputs = new PartSignals()
    this.schedule = new PartSchedule(this.inputs, this.counters)
  }
  // PLC→part device-IO bus: the latest tag values behaviors read. Two writers fill it: the program in the worker,
  // each scan (setInputTags), and the links to PLCs outside the app, from the main thread (setLinkTags). A run can
  // have both, the program for the default controller's tags and a named controller's link for `Cell2::...` ones
  // (core/io/controllerTag.ts), so each keeps its own layer and neither replaces the other's.
  private programTags: Record<string, number | boolean | string> = {}
  private linkTags: Record<string, number | boolean | string> = {}
  private inputTags: Record<string, number | boolean | string> = {}
  // Output ownership (ctx.tagDriven): tag keys the attached controller drives (its program outputs), pushed
  // once on attach / cleared on detach. Values are just `true`: behaviors read it with the same lookup as
  // the value table.
  private drivenTags: Record<string, number | boolean | string> = {}
  // C-interaction: part ids "used" since the last tick; tickBehaviors delivers ctx.used()=true once, then clears.
  private readonly pendingUse = new Set<string>()
  // the hand-device links pressed on each used part this tick (useLinks), when the press named one
  private readonly pendingUseLinks = new Map<string, string[]>()
  /** parts asked for something from outside their inputs this tick (a magazine's Test): a waiting one is called */
  private readonly poked = new Set<string>()
  /** part id -> the conveyor's current commanded speed (m/s), for spawner interlocks. Kept
   *  current via buildPart/destroyPart: a PLC speed change rewrites the conveyor's params,
   *  which changes its partSignature and rebuilds it through this same path. Read anywhere; written only here. */
  readonly conveyorSpeeds: ConveyorState | Map<string, number>
  readonly conveyorMotion = new Map<string, ConveyorMotion>()
  // A new identity wakes interlock readers on the next step.
  private conveyorSpeedsRev = 0
  private conveyorSnapshotRev = -1
  private conveyorSnapshot?: Interlocks
  // tagWrites' table, made again only when a part's written tags or the list of parts changed (bumps tagsRev). A part
  // hands over a new table on most of its calls, nearly always with the values it had (a 4,200-part line changed a
  // value on 2.5% of them), and merging every part's tags on every step cost a twentieth of its step.
  private tagsRev = 0
  private index?: { byId: ReadonlyMap<string, BehaviorRecord>; unique: boolean }
  private writes?: TagSlot[] | SignalImage
  private readonly offsets = new Map<BehaviorRecord, number>()
  private sensors?: BehaviorRecord[]
  private readonly changedSensors: BehaviorRecord[] = []
  private pendingFrame?: PartFrameChanges
  private readonly markedBeams = new Set<BehaviorRecord>()

  /** Only the worker drains these. A headless frame or a replay inspection consumes nothing. */
  drainFrameChanges(): PartFrameChanges | undefined {
    const pending = this.pendingFrame
    // A beam can keep the same hit while a machine edits the unit's marks in place.
    if (pending) for (const b of this.markedBeams) if (b.partId) pending.beams.add(b.partId)
    this.pendingFrame = { commands: new Set(), lamps: new Set(), tags: new Set(), beams: new Set(), speeds: new Set() }
    return pending
  }

  noteCommands(id: string, lamps = true): void {
    this.pendingFrame?.commands.add(id)
    if (lamps) this.pendingFrame?.lamps.add(id)
  }

  get speedRevision(): number { return this.conveyorSpeedsRev }

  get tagRevision(): number { return this.tagsRev }

  /** Frame patches and flow facts read the same live attachment rows. */
  partIndex() {
    if (this.index) return this.index
    const byId = new Map<string, BehaviorRecord>()
    let unique = true
    for (const b of this.behaviors) {
      if (!b.partId) continue
      if (byId.has(b.partId)) unique = false
      byId.set(b.partId, b)
    }
    return this.index = { byId, unique }
  }

  // Compile in attach order so duplicate tag writers keep their last-wins semantics.
  private tagWritesInOrder() {
    if (this.writes instanceof SignalImage) this.writes.flush()
    if (this.writes) return this.writes
    const names: string[] = []
    const values: TagSlot['value'][] = []
    this.offsets.clear()
    for (const b of this.behaviors) {
      const tags = b.tags
      if (!b.partId || !tags) continue
      this.offsets.set(b, names.length)
      for (const name in tags) {
        names.push(name)
        values.push(tags[name]!)
      }
    }
    if (!this.inputs) return this.writes = names.map((name, i) => ({ name, value: values[i]! }))
    return this.writes = new SignalImage(names, values)
  }

  /** Valid until the next parts phase. */
  outputSignals(): SignalImage | undefined {
    if (!this.inputs) return undefined
    const writes = this.tagWritesInOrder()
    return Array.isArray(writes) ? undefined : writes
  }

  beamReaders(): readonly BehaviorRecord[] {
    return this.sensors ??= this.behaviors.filter(b => b.partId && b.beamHits)
  }

  /** Flow facts read once after every parts phase. A new reader list needs a full pass. */
  changedBeamReaders(): readonly BehaviorRecord[] {
    return this.changedSensors
  }

  /** Flow also needs a new blocker when the SDK reading and the frame stay unchanged. */
  noteSensor(b: BehaviorRecord): void {
    // Parts run in attach order. A part's beam and tag writes are adjacent.
    const changed = this.changedSensors
    if (this.sensors && b.partId && b.beamHits && changed[changed.length - 1] !== b) changed.push(b)
  }

  setBeams(b: BehaviorRecord, hits: BehaviorRecord['beamHits']): void {
    if (hits === b.beamHits) return
    if (!hits || !b.beamHits) this.sensors = undefined
    b.beamHits = hits
    this.noteSensor(b)
    if (b.partId) this.pendingFrame?.beams.add(b.partId)
    this.markedBeams.delete(b)
    for (const name in hits) {
      if (hits[name]!.marks) {
        this.markedBeams.add(b)
        break
      }
    }
  }

  private layoutChanged(): void {
    this.plan.invalidate()
    this.schedule.reset()
    this.pendingFrame = undefined
    this.writes = this.sensors = undefined
    this.offsets.clear()
    this.changedSensors.length = 0
    this.tagsRev++
    this.index = undefined
  }
  private flatRev = -1
  private flat: Record<string, number | boolean | string> = {}

  readonly tagLog = new TagLog()
  get tagChangesLost() { return this.tagLog.lost }

  /** Initialize newly attached records from the image already sent to the PLC.
   * There is no input transition or new write to log at this boundary. */
  restoreImage(frame: BoxFrame): void {
    if (this.writes || this.partsRunning || this.behaviors.some(b => b.tags)) throw Error('Expected new component records')
    for (const b of this.behaviors) {
      const id = b.partId
      if (!id) continue
      const tags = frame.tags?.[id]
      if (tags) (b as { tags?: Record<string, SignalValue> }).tags = tags
      b.beamHits = frame.beamHits?.[id]
      b.lamps = frame.lamps?.[id]
      if (b.squash) b.squash = frame.squash?.[id] ?? {}
      b.subPoses = frame.subPoses?.[id]
      b.values = frame.values?.[id]
      b.displays = frame.displays?.[id]
    }
    this.tagsRev++
  }

  /** The writer slots of a new branch must match the completed parts phase,
   * including duplicate names. Restoring them is silent for tag observers. */
  restoreWriters(tables: readonly BehaviorRecord['tags'][]): void {
    if (this.partsRunning || this.behaviors.length !== tables.length) throw Error('Checkpoint writer layout mismatch')
    this.writes = undefined
    for (let i = 0; i < tables.length; i++) {
      const writer: { tags?: Record<string, SignalValue> } = this.behaviors[i]!
      writer.tags = tables[i]
    }
    this.tagsRev++
  }

  /** Start (an empty log, so the first step logs every value as it is) or stop logging tag changes. */
  recordTagChanges(on: boolean, send?: TagBatch): void {
    this.tagLog.record(on, send)
    if (!on) return
    // the tags parts hold already: they change only when a part writes again, so log them as they are
    for (const b of this.behaviors) {
      if (!b.partId || !b.tags) continue
      for (const tag in b.tags) this.tagLog.part(b.partId, tag, b.tags[tag]!)
    }
  }

  /** the changes logged since the last drain, oldest first */
  drainTagChanges(): TagChange[] { return this.tagLog.drain() }

  /** A step's parts phase begins at sim time `t`: log what the parts are handed, where it changed. */
  beginTick(t: number): void {
    this.changedSensors.length = 0
    this.inputs?.latch(this.inputTags)
    this.tagLog.beginTick(t, this.inputTags)
  }

  /** attach a record; it runs after every record attached before it */
  add(rec: BehaviorRecord): void {
    behavior.partTags(rec.handle)?.bind(this.inputs)
    this.behaviors.push(rec)
    this.layoutChanged()
  }

  /** A retained rig and its physics facets refer to the record by identity. */
  replaceHandle(rec: BehaviorRecord, handle: number): void {
    const reload = this.plan.prepareReload(this, rec)
    // Remove old tag and beam subscriptions while the old sleep state exists.
    this.schedule.wake(rec)
    this.schedule.releaseClock(rec)
    this.dropCounter(rec)
    behavior.destroy(rec.handle)
    rec.handle = handle
    rec.sleep = undefined
    rec.input = undefined
    behavior.partTags(handle)?.bind(this.inputs)
    reload?.(rec)
    // The writer keeps its position. setPartTags invalidates the output image
    // only if the first publication changes its keys.
    this.plan.edit(rec, this.schedule)
  }

  /** the record attached last (a builder tags the one it just attached with its part id) */
  last(): BehaviorRecord | undefined {
    return this.behaviors[this.behaviors.length - 1]
  }

  /** PLC→part: hold the latest ST tag values so the next tick feeds them to behaviors as inputs.
   *  Value-diffed: a push that changes nothing keeps the current table object. That matters because
   *  behaviors hold tag tables by reference (embeddedBehavior ref-swaps cur/prev, so replacing the object
   *  is the change signal). */
  setInputTags(tags: Record<string, number | boolean | string>): void {
    if (this.programTags === tags) return
    const names = signalNames(tags)
    const same = names && names === signalNames(this.programTags)
      ? sameValues(names, this.programTags, tags) : flatRecEq(this.programTags, tags)
    if (same) return
    this.programTags = tags
    this.joinInputs()
  }

  /** PLC→part from the links to PLCs outside the app: every tag they drive, as last written. Value-diffed the same way. */
  setLinkTags(tags: Record<string, number | boolean | string>): void {
    if (flatRecEq(this.linkTags, tags)) return
    this.linkTags = tags
    this.joinInputs()
  }

  /** The table behaviors read: one layer as it is when the other is empty (the usual run, and no copy), else both. */
  private joinInputs(): void {
    if (Object.keys(this.linkTags).length === 0) this.inputTags = this.programTags
    else if (Object.keys(this.programTags).length === 0) this.inputTags = this.linkTags
    else this.inputTags = { ...this.programTags, ...this.linkTags }
  }

  captureInputs() {
    const program = { ...this.programTags }, link = { ...this.linkTags }, driven = Object.keys(this.driven)
    const uses = [...this.pendingUse], poked = [...this.poked]
    const links = structuredClone(this.pendingUseLinks)
    const log = this.tagLog.capture()
    return (bus: BehaviorBus) => {
      for (const id of uses) {
        bus.use(id)
        for (const link of links.get(id) ?? []) bus.use(id, link)
      }
      for (const id of poked) bus.poke(id)
      log(bus.tagLog)
      bus.setDrivenTags(driven)
      bus.setInputTags(program)
      bus.setLinkTags(link)
    }
  }

  /** the tag table the current tick hands every behavior */
  get tags(): Record<string, number | boolean | string> {
    return this.inputTags
  }

  /** Output ownership: hold the global tag keys the attached controller drives (ctx.tagDriven). */
  setDrivenTags(tags: string[]): void {
    if (this.inputs && !this.inputs.declare(tags)) return
    const rec: Record<string, number | boolean | string> = Object.create(null)
    for (const t of tags) rec[t] = true
    if (this.inputs) {
      for (const b of this.behaviors) behavior.partTags(b.handle)?.bind(this.inputs)
    }
    this.drivenTags = rec
  }

  /** the driven-key table the current tick hands every behavior */
  get driven(): Record<string, number | boolean | string> {
    return this.drivenTags
  }

  // Whether a part's tags may be written: only while the parts run (SimWorld.step). The scans for the next step
  // are asked for when the parts have run (sim/plcThread.ts), so a tag written later in the step would reach a
  // controller on its own worker a step late, and one on this worker on time.
  private partsRunning = false

  /** The parts phase of a step begins (true) or has ended (false). */
  partsPhase(running: boolean): void {
    this.partsRunning = running
    if (!running && this.writes instanceof SignalImage) this.writes.flush()
  }

  /** part→PLC: hold the tags a part wrote on its call. Refused outside the parts phase. A table with the values the
   *  part holds already is not taken: the part keeps the one it has, and tagWrites its table. */
  setPartTags(b: BehaviorRecord, tags: Record<string, number | boolean | string>, bank?: LogicTags): void {
    if (!this.partsRunning) throw new Error("a part's tags are written in the parts phase of a step only (src/plc/DEVICE-IO.md, the program scans on a worker of its own)")
    const live = b.logicTags
    if (live && live === bank) {
      if (!live.count) return
      this.updateLogicTags(b, live)
      this.published(b, tags, tags)
      return
    }
    const held = b.tags
    if (held === tags) return
    const keys = signalNames(tags)
    const sameLayout = held && keys && keys === signalNames(held)
    if (held && (sameLayout ? sameValues(keys, held, tags) : flatRecEq(held, tags))) return
    // Value-only changes update just this writer's slots. A new layout needs attach order again.
    if (this.writes && b.partId) {
      const start = this.offsets.get(b)
      const names = keys ?? Object.keys(tags)
      if (start === undefined || !held || (!sameLayout && Object.keys(held).length !== names.length)) this.writes = undefined
      else for (let i = 0; i < names.length; i++) {
        const at = start + i
        const name = names[i]!
        if (sameLayout && Object.is(held[name], tags[name])) continue
        const writes = this.writes
        if ((Array.isArray(writes) ? writes[at]!.name : writes.names[at]) !== name) {
          this.writes = undefined
          break
        }
        if (Array.isArray(writes)) writes[at]!.value = tags[name]!
        else writes.queue(at, tags[name]!)
      }
    }
    if (bank || live) {
      b.logicTags = bank
      Object.defineProperty(b, 'tags', {
        enumerable: true, configurable: true,
        ...(bank ? { get: () => bank.snapshot() } : { value: tags, writable: true }),
      })
    } else (b as { tags?: Record<string, SignalValue> }).tags = tags
    this.published(b, held, tags)
    if (this.tagLog.active && b.partId) {
      for (const tag of keys ?? Object.keys(tags)) {
        if (!held || !Object.is(held[tag], tags[tag])) this.tagLog.part(b.partId, tag, tags[tag]!)
      }
    }
  }

  /** Only the writer's numeric columns change in place. Its signal offsets
   * stay in attachment order even if another part writes the same names. */
  private updateLogicTags(b: BehaviorRecord, bank: LogicTags): void {
    const start = this.writes && b.partId ? this.offsets.get(b) : undefined
    if (start === undefined && b.partId) this.writes = undefined
    const writes = this.writes
    const log = this.tagLog.active && b.partId
    for (let i = 0; i < bank.count; i++) {
      const slot = bank.changed[i]!
      const value = bank.publish(slot)
      if (writes && start !== undefined) {
        if (Array.isArray(writes)) writes[start + slot]!.value = value
        else writes.queue(start + slot, value)
      }
      if (log) this.tagLog.part(log, bank.names[slot]!, value)
    }
    bank.commit()
  }

  private published(b: BehaviorRecord, held: BehaviorRecord['tags'], tags: Record<string, SignalValue>) {
    this.plan.devices.published(b, held, tags)
    if (b.beamHits) this.noteSensor(b)
    if (b.partId) this.pendingFrame?.tags.add(b.partId)
    this.tagsRev++
  }

  /** part→PLC: the tags behaviors wrote on the last step, flattened across parts in attach order, last wins,
   *  partId-gated (SimWorld.behaviorTagWrites). The same object until one of them changes: read only. */
  tagWrites(): Record<string, number | boolean | string> {
    if (this.flatRev === this.tagsRev) return this.flat
    const flat: Record<string, number | boolean | string> = {}
    const writes = this.tagWritesInOrder()
    if (!Array.isArray(writes)) {
      for (let i = 0; i < writes.names.length; i++) flat[writes.names[i]!] = writes.read(i)!
    } else for (const slot of writes) flat[slot.name] = slot.value
    this.flat = flat
    this.flatRev = this.tagsRev
    return flat
  }

  /** {@link tagWrites}, one write at a time and in the same order, with no table built: a later write of a tag is
   *  the one that counts, as there. For a reader that keeps them elsewhere (sim/plcThread.ts). */
  eachTagWrite(put: (name: string, value: number | boolean | string) => void): void {
    const writes = this.tagWritesInOrder()
    if (!Array.isArray(writes)) {
      for (let i = 0; i < writes.names.length; i++) put(writes.names[i]!, writes.read(i)!)
    } else for (const slot of writes) put(slot.name, slot.value)
  }

  /** C-interaction: register a "use" on a part; wasUsed reads true for it on the next tick */
  use(partId: string, link?: string): void {
    this.pendingUse.add(partId)
    if (link === undefined) return
    const links = this.pendingUseLinks.get(partId)
    if (!links) this.pendingUseLinks.set(partId, [link])
    else if (!links.includes(link)) links.push(link)
  }

  /** the hand-device links pressed on this part this tick, or undefined */
  usedLinks(partId: string): string[] | undefined {
    return this.pendingUseLinks.get(partId)
  }

  /** was any part clicked for this tick? */
  get anyUse(): boolean {
    return this.pendingUse.size > 0 || this.poked.size > 0
  }

  /** call this part on the next tick even if it waits for its inputs: something it must answer came another way */
  poke(partId: string): void {
    this.poked.add(partId)
  }

  wasPoked(partId: string): boolean {
    return this.poked.has(partId)
  }

  wasUsed(partId: string): boolean {
    return this.pendingUse.has(partId)
  }

  /** end of a tick: each "use" pulses ctx.used() for exactly the tick after the click */
  clearUses(): void {
    this.pendingUse.clear()
    this.pendingUseLinks.clear()
    this.poked.clear()
  }

  /** Record a part's commanded conveyor speed; the snapshot behaviors read is rebuilt only when one changes. */
  setConveyorSpeed(id: string, v: number, restored?: ConveyorMotion): void {
    const previous = this.conveyorSpeeds.get(id)
    if (!restored && Object.is(previous, v)) return
    if (restored) this.conveyorMotion.set(id, restored)
    else if (v || previous) {
      this.conveyorMotion.set(id, conveyorMotion(this.conveyorMotion.get(id), previous ?? 0, v, this.seconds()))
    }
    this.conveyorSpeeds.set(id, v)
    this.pendingFrame?.speeds.add(id)
    this.conveyorSpeedsRev++
  }

  /** a speed-bearing part no longer exists to interlock against */
  deleteConveyorSpeed(id: string): void {
    if (this.conveyorSpeeds.delete(id)) {
      this.conveyorMotion.delete(id)
      this.pendingFrame?.speeds.add(id)
      this.conveyorSpeedsRev++
    }
  }

  /** every conveying part's commanded speed as one object, the same object until a speed changes; undefined ⇒ no
   *  conveyors */
  speedSnapshot(): Interlocks | undefined {
    if (this.conveyorSnapshotRev !== this.conveyorSpeedsRev) {
      const live = this.conveyorSpeeds
      this.conveyorSnapshot = !live.size ? undefined : live instanceof ConveyorState ? live.latch() : Object.fromEntries(live)
      this.conveyorSnapshotRev = this.conveyorSpeedsRev
    }
    return this.conveyorSnapshot
  }

  /** destroy these behavior instances and drop their records (their part is rebuilt or deleted) */
  remove(recs: readonly BehaviorRecord[]): void {
    for (const b of recs) behavior.destroy(b.handle)
    this.detach(recs)
  }

  /** drop these records and leave their instances alive, for a part rebuilt at a new pose to take again */
  detach(recs: readonly BehaviorRecord[]): void {
    const gone = new Set(recs)
    for (const b of gone) {
      this.markedBeams.delete(b)
      this.schedule.releaseClock(b)
      this.dropCounter(b)
    }
    let n = 0
    for (const b of this.behaviors) if (!gone.has(b)) this.behaviors[n++] = b
    this.behaviors.length = n
    this.layoutChanged()
  }

  private dropCounter(b: BehaviorRecord): void {
    if (!b.counter) return
    this.counters.release(b.counter)
    b.counter = undefined
  }

  /** destroy every behavior instance and drop the records (the world is going) */
  destroyAll(): void {
    this.markedBeams.clear()
    for (const b of this.behaviors) {
      this.schedule.releaseClock(b)
      this.dropCounter(b)
      behavior.destroy(b.handle)
    }
    this.behaviors.length = 0
    this.layoutChanged()
  }
}

function sameValues(names: readonly string[], a: Record<string, SignalValue>, b: Record<string, SignalValue>): boolean {
  for (const name of names) if (!Object.is(a[name], b[name])) return false
  return true
}
