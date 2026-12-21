// Flow facts: what physically happened to the cargo on a running line, reported as facts, never verdicts.
//
// An agent or an engineer building a line loses most of its time on physical problems nothing reports: a box falls
// off a belt, a pusher tips a box that is coasting to a stop, a tumbling box flickers a photo eye into a second edge
// (which slips a tracking queue), a box sits still while the belt under it runs. The tracker watches every step and
// says so, with the time, the place and the part. It never judges: an accumulating line holds boxes still on purpose,
// and that is still reported, as a fact, for whoever reads the run to weigh.
//
// Pure and deterministic: fed one step at a time from the same rows the frame carries (ids, poses, sizes, kinds), the
// sensor beams' raw hits, the parts' tag writes and the live conveyor speeds. The sim runs it after every step
// (sim/flowFacts.ts); the headless runner and check-flow read what it collected (docs/project-tests.md "Flow facts").
import type { ConditionHit, ConditionRule } from './conditions'
import { BeamAction, ContactAction, EventAction, Field, FlowMotion, Observation } from './flowModule'
import { ELEVATED, FLICKER_GAP, MAX_FACTS, STALL_MERGE_GAP, SUPPORT_LOOKUP_AFTER, SUPPORT_TOL, TIP_DEG } from '../oipFlow.generated'
export { DROP_CONFIRM, FLICKER_GAP, MAX_FACTS, STALL_MERGE_GAP, STALL_TIME, THROUGH_MERGE } from '../oipFlow.generated'
import { partDisplayNames } from '../parts/partDisplayName'
import type { CargoChanges } from '../cargoChanges'
import { ConveyorSupport, type ConveyorZones, type StallSupport } from './conveyorSupport'
import { CARGO_CAP_HEAVY, capsOfKind, cargoKindName, cargoKindProduct } from '../frame'
import type { PartInstance } from '../types'

import { FLOW_FACT_KINDS, ignoredEvent, type EventBreakpoint, type EventMatch, type FlowFactKind } from './eventRules'
export { FLOW_FACT_KINDS, sameEvent, type EventMatch, type FlowFactKind } from './eventRules'

export interface ZoneBreakpoint {
  name?: string
  logOnly?: boolean
  part: string
  link: string
  cargo?: number
  exit?: boolean
  disabled?: boolean
}

export function zoneKey(zone: ZoneBreakpoint): string {
  return JSON.stringify([zone.part, zone.link, zone.cargo, !!zone.exit])
}

export interface FlowBreakpoints {
  ignored?: readonly EventMatch[]
  repeats?: readonly EventBreakpoint[]
  kinds: readonly FlowFactKind[]
  stallSeconds: number
  conditions?: readonly ConditionRule[]
  zones?: readonly ZoneBreakpoint[]
}

export type BreakpointHit = FlowFact | ConditionHit
  | { kind: 'zone'; zoneKey: string; exit?: boolean; t: number; part: string; link: string; cargo: number; at: [number, number, number] }

/**
 * One physical fact about the run. `id` is the fact's own: a fact that is still unfolding (a stall) is reported when
 * it starts and again, under the same id, when it ends, so a reader keeps the latest record per id.
 */
export interface FlowFact {
  id: number
  kind: FlowFactKind
  /** sim time (s) the fact happened: a stall's start, a flicker's re-block, a drop's floor contact */
  t: number
  /** world position (m, rounded to mm) of the cargo, or of the beam's blocked point for a flicker */
  at: [number, number, number]
  /** the cargo body's frame id (BoxFrame.ids) */
  cargo?: number
  /** the cargo's own scene part id, for authored cargo */
  cargoPart?: string
  /** The scene tree label at the event, retained after the product leaves the scene. */
  cargoName?: string
  product?: string
  /** the part the fact is about: the conveyor a box was on or over, the sensor that flickered, or the part the box
   *  came from when it was over nothing */
  part?: string
  /** flicker: the beam's link name */
  link?: string
  /** flicker: how long the beam read clear (s) */
  gap?: number
  /** flicker: the sensor's BOOL tags that changed during the gap (what the program saw) */
  tags?: string[]
  /** flicker / through: how many this record stands for (repeats close together are merged) */
  count?: number
  /** tipped: the box's up axis from vertical (degrees) when it passed the threshold */
  angle?: number
  /** dropped / lost: the height (m) the box's bottom was supported at before it fell */
  from?: number
  /** stalled / through: how long (s) it lasted; absent while it is still going */
  duration?: number
  /** stalled / through: true when the run ended with it still going */
  ongoing?: boolean
  /** stalled: the most boxes held still on the conveyor at once during it */
  boxes?: number
  /** stalled: the conveyor's live commanded speed (m/s, or rad/s for a curve) when it started */
  speed?: number
  /** stalled: the solids the stalled boxes touched when each stopped, other than the conveyor's own decks, the floor
   *  and other cargo: a part id, with the link for a part of several solids (`wrapper-1 (COL_Body_64)`).
   *  inside: the solids the body started in, deepest first, named the same way, and `floor` for the floor */
  against?: string[]
  /** inside: how far (m) the body reached into the deepest of the solids it started in.
   *  through: the deepest the moving link or held load reached into the solid */
  depth?: number
  /** through: the moving part is seated on the solid's part, or the solid's part on it (their `parent`) */
  seated?: boolean
  message: string
}

/** One cargo row the tracker reads: a LiveBox satisfies it, and so does a plain object in a unit test. */
export interface FlowBody {
  readonly id: number
  readonly hx: number
  readonly hy: number
  readonly hz: number
  readonly kind: number
  /** CARGO_CAP_* bits; a body without them (a unit test's plain object) has its kind's */
  readonly caps?: number
  readonly partId: string | null
  readonly product?: string
}

/** A beam's raw reading this step (FrameBeamHit, before any normally-closed inversion). */
export interface FlowBeamReading {
  readonly hit: boolean
  readonly distance: number
}

export interface FlowBeamRow {
  readonly partId?: string
  readonly beamHits?: Readonly<Record<string, FlowBeamReading>>
  /** Cargo hit by each ray and the nearest ray of each curtain. The pilot has no cargo id. */
  readonly beamBoxes?: Readonly<Record<string, { readonly id: number } | undefined>>
  readonly tags?: Readonly<Record<string, number | boolean | string>>
}

/** One step's worth of input. Everything is read, nothing is kept by reference past the call. */
export interface FlowStepInput {
  /** sim time (s) of the state these rows hold */
  t: number
  count: number
  bodies: ArrayLike<FlowBody>
  /** Pose changes since the preceding snapshot. A new layout or owner requires a full pass. */
  changes?: CargoChanges
  /** Same rows, shapes and owners. Only x and z changed since the preceding revision. */
  horizontal?: boolean
  /** With unchanged speeds and holds, visit these sorted rows. A new
   *  key is required whenever the set of omitted cargo IDs changes.
   *  Layout edits supply stable slots and explicit removals. */
  activeRows?: { key: object; rows: readonly number[] }
  /** Stable runtime slot per dense row. An id check guards reuse after removal. */
  slots?: Uint32Array
  /** Cargo ids that left in this step, in creation order. */
  removedIds?: readonly number[]
  /** 7 per row, aligned with `bodies`: x y z qx qy qz qw */
  poses: ArrayLike<number>
  /** a body a holder (gripper, pin, the pilot) has: not falling, not tipping, not stalling on its own account */
  isHeld?: (id: number) => boolean
  /** Live rows for timed gaps. Readings and tag tables are replaced on change. */
  beamRows?: ReadonlyMap<string, FlowBeamRow>
  /** Rows with changed readings, blockers or tags in attachment order. Omit for a complete scan. */
  beamParts?: readonly FlowBeamRow[]
  /** live commanded conveyor speed by part id (m/s, or rad/s for a curve); 0 = stopped */
  speeds?: Pick<ReadonlyMap<string, number>, 'get'>
  /** A flex conveyor can hold a case while its entry still runs. */
  zones?: ConveyorZones
  /** World point of a flicker, on the ray that broke the beam again. */
  beamPoint?: (part: string, link: string, distance: number) => [number, number, number] | undefined
  /** the solids a cargo body touches, other than `conveyor`'s decks, the floor and other cargo. Asked once for each
   *  body that starts to stall, so a stall can say what holds the load back */
  touching?: (cargo: number, conveyor: string) => readonly FlowContact[]
}

/** A solid a body touches: a part, and its link when the part has several solids. */
export interface FlowContact {
  part: string
  link?: string
}

/** A solid a body started inside, and how far (m) into it: a part (with its link), or the floor. */
export interface FlowOverlap {
  part?: string
  link?: string
  floor?: boolean
  depth: number
}

/** A body the sim moves directly (a driven rig link, or a load a gripper holds) reaching into another part's solid
 *  this step. The physics never stops such a body, so this is the only report of it. */
export interface FlowThrough {
  /** the part whose link moved, or whose gripper holds `cargo` */
  part: string
  /** the moving link; absent for a held load */
  link?: string
  /** the held load's cargo frame id */
  cargo?: number
  /** the solid: its part, and its link when the part has several solids; absent part = the floor */
  against: { part?: string; link?: string }
  depth: number
  at: readonly number[]
  seated?: boolean
}

/** The host retains project identities and references into the event log.
 * Kinematics and the support trail share one numerical slot in the tracker. */
interface BodyState {
  id: number
  partId: string | null
  kind: number
  seen: number
  motion: number
  support: StallSupport | null | undefined
  stalling: StallEpisode | null
  origin: string | null
  pending: Omit<FlowFact, 'id'> | null
}

function stallSpeed(input: FlowStepInput, support: StallSupport): number {
  return support.zone === undefined ? input.speeds?.get(support.part) ?? 0 : input.zones?.speed(support.part, support.zone) ?? 0
}

interface StallEpisode {
  part: string
  fact: FlowFact
  bodies: Set<number>
  /** when its last body stopped stalling (undefined while one still is) */
  emptySince: number | undefined
  /** what its boxes touched when each stopped (FlowFact.against) */
  against: FlowContact[]
}

interface BeamState {
  blocked: boolean
  /** Keep the last actual hit across a gap, even when the body leaves the scene. */
  lastCargo: number | undefined
  clearAt: number
  /** the sensor's tags as they were before the gap, and the BOOL ones that differed during it */
  baseline: Readonly<Record<string, number | boolean | string>> | undefined
  toggled: Set<string> | null
  /** the last flicker record on this beam, for merging repeats */
  last: FlowFact | null
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000
const fmt = (v: number, d = 2): string => v.toFixed(d)

/** Read-only geometry and labels can be shared by runs of the same layout. */
export function flowLayout(parts: readonly PartInstance[]) {
  const positions = new Map<string, [number, number, number]>()
  for (const p of parts) positions.set(p.id, [round3(p.position[0]), round3(p.position[1]), round3(p.position[2])])
  return { conveyors: new ConveyorSupport(parts), names: partDisplayNames(parts), positions }
}

/**
 * The tracker. Construct it with the scene's parts, call {@link step} after every physics step, {@link lost} when a
 * body is culled below the world, {@link noteOrigin} when a part spawns one, and {@link finish} when the run ends.
 * Memory is bounded: state per live body and per beam only, and at most {@link MAX_FACTS} facts.
 */
export class FlowFactTracker {
  private readonly motion = new FlowMotion()
  private readonly bodies = new Map<number, BodyState>()
  /** last step's state per row, so a step finds each body's without a lookup while the rows have not shifted */
  private rowStates: (BodyState | undefined)[] = []
  private previousCount = -1
  private travel?: { rows: BodyState[]; first: number }
  private resting?: object
  private supportBacklog = false
  private poseRevision = -1
  private watchingRows = new Uint32Array(0)
  private watchingCount = 0
  private active = new Uint32Array(0)
  private readonly beams = new Map<string, Map<string, BeamState>>()
  private firstEmpty = Infinity
  private readonly stalls = new Map<string, StallEpisode>()
  /** what passes through what, by pair, while it lasts (through) */
  private readonly throughs = new Map<string, FlowFact>()
  /** a pair's record after its last pass ended, and when that was: a pass within THROUGH_MERGE counts in it */
  private readonly throughsDone = new Map<string, { fact: FlowFact; end: number }>()
  /** origins noted before the body's first step (the spawn happens mid-step, the row shows up the same step) */
  private readonly pendingOrigins = new Map<number, string>()
  /** the previous step's tag writes per sensor part (a fresh object per step, so holding it is free) */
  private readonly prevTags = new Map<string, Readonly<Record<string, number | boolean | string>>>()
  /** Earliest clear time per part. Unchanged readings only need a visit when a gap expires. */
  private readonly watching = new Map<string, number>()
  private layout: ReturnType<typeof flowLayout>
  private readonly stored: FlowFact[] = []
  private readonly dirty = new Set<FlowFact>()
  get breakpoints() { return this.motion.breakpoints }
  set breakpoints(config: FlowBreakpoints) { this.motion.breakpoints = config }
  private hit?: FlowFact
  onLog?: (hit: FlowFact) => void

  private lineState() {
    return { motion: this.motion.snapshot(), bodies: this.bodies, stalls: this.stalls, throughs: this.throughs,
      throughsDone: this.throughsDone, stored: this.stored, nextId: this.nextId,
      dirty: this.dirty, hit: this.hit, events: this.motion.eventState(this.stalls.values()),
      beams: this.beams, prevTags: this.prevTags, watching: this.watching, pendingOrigins: this.pendingOrigins,
      stamp: this.stamp, lastT: this.lastT, overflow: this.overflow }
  }

  private static copyHistory(state: ReturnType<FlowFactTracker['lineState']>) {
    // Copy each mutable fact once, including records that exceeded the
    // log limit. A live stall and a beam can still amend a saved record.
    const beams = new Map<string, Map<string, BeamState>>()
    const merging: BeamState[] = []
    for (const [part, links] of state.beams) {
      const fresh = new Map<string, BeamState>()
      for (const [name, b] of links) {
        const copy = { ...b, toggled: b.toggled && new Set(b.toggled) }
        if (copy.last) merging.push(copy)
        fresh.set(name, copy)
      }
      beams.set(part, fresh)
    }
    const { last, ...events } = structuredClone({
      stalls: state.stalls, throughs: state.throughs, throughsDone: state.throughsDone,
      stored: state.stored, last: merging.map(b => b.last),
      dirty: state.dirty, hit: state.hit, events: state.events,
    })
    for (let i = 0; i < merging.length; i++) merging[i]!.last = last[i]!
    const bodies = new Map<number, BodyState>()
    for (const [id, b] of state.bodies) {
      bodies.set(id, { ...b, pending: b.pending && structuredClone(b.pending),
        stalling: b.stalling && events.stalls.get(b.stalling.part)! })
    }
    return { ...state, ...events, bodies, beams, prevTags: new Map(state.prevTags),
      watching: new Map(state.watching), pendingOrigins: new Map(state.pendingOrigins) }
  }

  fixedLineHistory() {
    return FlowFactTracker.copyHistory(this.lineState())
  }

  restoreFixedLineHistory(history: ReturnType<FlowFactTracker['fixedLineHistory']>): void {
    if (this.stamp || this.stored.length) throw new Error('Expected a fresh flow tracker')
    const copy = FlowFactTracker.copyHistory(history)
    this.motion.restore(copy.motion)
    this.motion.restoreEvents(copy.events)
    this.hit = copy.hit
    for (const fact of copy.dirty) this.dirty.add(fact)
    for (const [id, state] of copy.bodies) this.bodies.set(id, state)
    for (const [id, stall] of copy.stalls) {
      this.stalls.set(id, stall)
      if (stall.emptySince !== undefined) this.firstEmpty = Math.min(this.firstEmpty, stall.emptySince)
    }
    for (const [key, fact] of copy.throughs) this.throughs.set(key, fact)
    for (const [key, done] of copy.throughsDone) this.throughsDone.set(key, done)
    for (const [id, beams] of copy.beams) this.beams.set(id, beams)
    for (const [id, tags] of copy.prevTags) this.prevTags.set(id, tags)
    for (const [id, since] of copy.watching) this.watching.set(id, since)
    for (const [id, origin] of copy.pendingOrigins) this.pendingOrigins.set(id, origin)
    for (const fact of copy.stored) this.stored.push(fact)
    this.nextId = copy.nextId
    this.stamp = copy.stamp
    this.lastT = copy.lastT
    this.overflow = copy.overflow
  }

  /** A merged stall can linger after the last box moves. Pause only while a box is still held. */
  takeBreakpoint(): FlowFact | undefined {
    if (this.hit) {
      const hit = this.hit
      this.hit = undefined
      return hit
    }
    if (this.stalls.size && this.motion.watchesStalls) {
      for (const { fact, bodies } of this.stalls.values()) {
        const action = this.motion.action(fact, fact.id, this.lastT - fact.t, bodies.size > 0)
        if (action === EventAction.Pause) return fact
        if (action === EventAction.Log) this.onLog?.(fact)
      }
    }
  }

  private nextId = 1
  private stamp = 0
  private lastT = 0
  /** facts that happened past {@link MAX_FACTS}, counted and not kept */
  overflow = 0

  constructor(parts: readonly PartInstance[] | ReturnType<typeof flowLayout>) {
    this.layout = 'conveyors' in parts ? parts : flowLayout(parts)
  }

  setParts(parts: readonly PartInstance[]): void {
    this.resting = this.travel = undefined
    this.layout = flowLayout(parts)
  }

  /** every fact so far, in the order they happened (a stall's record is updated in place when it ends) */
  facts(): readonly FlowFact[] {
    return this.stored
  }

  /** the facts added or updated since the last call, as copies (for shipping across a thread) */
  drain(): FlowFact[] {
    if (this.dirty.size === 0) return []
    const out: FlowFact[] = []
    for (const f of this.dirty) out.push({ ...f, at: [...f.at], ...(f.tags ? { tags: [...f.tags] } : {}) })
    this.dirty.clear()
    return out
  }

  /** a part spawned this body (its row appears this step); the fact about it can then name where it came from */
  noteOrigin(id: number, part: string): void {
    const st = this.bodies.get(id)
    if (st) st.origin = part
    else this.pendingOrigins.set(id, part)
  }

  /** a body was culled below the world (it fell off the ground plane), at time `t` and position x y z */
  lost(id: number, t: number, x: number, y: number, z: number, cargoPart: string | null): void {
    const st = this.bodies.get(id)
    const over = st ? this.lastOn(st) : null
    const part = over ?? st?.origin ?? undefined
    const height = st && this.motion.read(st.motion)[Field.SupportBottom]
    this.emit({
      kind: 'lost',
      t,
      at: [round3(x), round3(y), round3(z)],
      cargo: id,
      ...(cargoPart ? { cargoPart } : {}),
      ...(part ? { part } : {}),
      ...(height !== undefined && height > ELEVATED ? { from: round3(height) } : {}),
      message: `${this.product(id, cargoPart, st?.kind)} fell off the world (below the ground) at x ${fmt(x)} z ${fmt(z)}${over ? `, last over ${this.label(over)}` : part ? `, from ${this.label(part)}` : ''}`,
    })
    if (st) this.forget(id, st, t)
  }

  /** A part spawned a body reaching into a solid: a deck, a frame, the floor. The solver then pushes it out, or holds
   *  it there, riding in the deck, so it is reported where it started. `kind` is the body's cargo kind, `at` its
   *  centre. */
  startedInside(id: number, t: number, at: readonly number[], kind: number, origin: string, overlaps: readonly FlowOverlap[]): void {
    if (overlaps.length === 0) return
    const sorted = [...overlaps].sort((a, b) => b.depth - a.depth)
    const named = sorted.map((o) => `${o.floor ? 'the floor' : o.link === undefined ? this.label(o.part!) : `${this.label(o.part!)} link '${o.link}'`} (${Math.round(o.depth * 1000)} mm)`)
    this.emit({
      kind: 'inside',
      t,
      at: [round3(at[0] ?? 0), round3(at[1] ?? 0), round3(at[2] ?? 0)],
      cargo: id,
      part: origin,
      depth: round3(sorted[0]!.depth),
      against: sorted.map((o) => (o.floor ? 'floor' : o.link === undefined ? o.part! : `${o.part!} (${o.link})`)),
      message: `${cargoKindName(kind)} ${id} started inside ${named.join(', ')} when ${this.label(origin)} spawned it`,
    })
  }

  /** a robot's job ended on a failed step: a grip that held nothing, a wait whose limit ran out. It is the cargo's
   *  story too (the case was not there to pick), and the robot's Fault tag alone does not say which step or why. */
  failed(part: string, t: number, at: readonly number[], message: string): void {
    this.emit({ kind: 'failed', t, at: [round3(at[0] ?? 0), round3(at[1] ?? 0), round3(at[2] ?? 0)], part, message: `${this.label(part)}: ${message}` })
  }

  /** This step's driven bodies inside other parts' solids (FlowThrough). A pair seen on the step before continues
   *  its fact, keeping the deepest reach; a pair not seen this step ended, and its fact gets how long it lasted. The
   *  caller only looks at bodies that moved, so a link parked inside a solid ends its fact when it stops. */
  through(t: number, hits: readonly FlowThrough[]): void {
    if (hits.length === 0 && this.throughs.size === 0) return
    const seen = new Set<string>()
    for (const h of hits) {
      const solid = h.against.part === undefined ? 'floor' : h.against.link === undefined ? h.against.part : `${h.against.part} (${h.against.link})`
      const key = `${h.part}|${h.link ?? ''}|${h.cargo ?? ''}|${solid}`
      seen.add(key)
      const open = this.throughs.get(key)
      const done = open ? undefined : this.throughsDone.get(key)
      const action = this.motion.runtime.through(open?.depth ?? NaN, h.depth, done ? t - done.end : Infinity)
      if (open) {
        if (action === ContactAction.Deeper) {
          open.depth = round3(h.depth)
          open.message = this.throughMessage(open, h)
          this.dirty.add(open)
        }
        continue
      }
      if (done && action === ContactAction.Merge) {
        const f = done.fact
        f.count = (f.count ?? 1) + 1
        delete f.ongoing
        if (h.depth > (f.depth ?? 0)) f.depth = round3(h.depth)
        f.message = this.throughMessage(f, h)
        this.throughs.set(key, f)
        this.throughsDone.delete(key)
        this.dirty.add(f)
        continue
      }
      const f = this.emit({
        kind: 'through',
        t,
        at: [round3(h.at[0] ?? 0), round3(h.at[1] ?? 0), round3(h.at[2] ?? 0)],
        part: h.part,
        ...(h.link !== undefined ? { link: h.link } : {}),
        ...(h.cargo !== undefined ? { cargo: h.cargo } : {}),
        against: [solid],
        depth: round3(h.depth),
        ...(h.seated ? { seated: true } : {}),
        message: '',
      })
      f.message = this.throughMessage(f, h)
      this.throughs.set(key, f)
    }
    for (const [key, f] of this.throughs) {
      if (seen.has(key)) continue
      this.throughs.delete(key)
      // a counted record's duration is the time from its first pass to the end of its last
      f.duration = round3(Math.max(0, t - f.t))
      this.throughsDone.set(key, { fact: f, end: t })
      this.dirty.add(f)
    }
  }

  private throughMessage(f: FlowFact, h: FlowThrough): string {
    const who = h.cargo !== undefined ? `the load ${this.label(h.part)} holds (${f.cargoName ?? 'cargo ' + h.cargo})` : `${this.label(h.part)} link '${h.link}'`
    const solid = h.against.part === undefined ? 'the floor' : h.against.link === undefined ? this.label(h.against.part) : `${this.label(h.against.part)} link '${h.against.link}'`
    const times = f.count && f.count > 1 ? ` (${f.count} times)` : ''
    return `${who} passed through ${solid}, ${Math.round((f.depth ?? 0) * 1000)} mm deep${times}${f.seated ? ' (one is seated on the other)' : ''}`
  }

  /** Merge movement with the rows still waiting on a timer or support check. Row order
   *  matters because only a limited number of supports are looked up each step. */
  private activeRows({ changes, count }: FlowStepInput, watched: number): number {
    const previous = this.poseRevision
    this.poseRevision = changes?.revision ?? -1
    if (!changes) return count
    if (this.active.length < count) {
      this.active = new Uint32Array(Math.max(count, this.active.length * 2))
      this.watchingRows = new Uint32Array(this.active.length)
    }
    if (changes.full || previous + 1 !== changes.revision || count !== this.previousCount || watched === count) return count
    if (!watched) return changes.length
    if (!changes.length) return watched
    let n = 0
    let a = 0
    let b = 0
    while (a < watched || b < changes.length) {
      const pending = a < watched ? this.watchingRows[a]! : count
      const moved = b < changes.length ? changes.rows[b]! : count
      this.active[n++] = Math.min(pending, moved)
      if (pending <= moved) a++
      if (moved <= pending) b++
    }
    return n
  }

  // Keep the sampling phase of every trail. When the entire line is still,
  // stall deadlines can also advance without reading each pose or speed.
  private restingTrails({ key, rows }: NonNullable<FlowStepInput['activeRows']>, slots?: Uint32Array) {
    const runtime = this.motion.runtime
    runtime.rest_begin()
    let next = 0
    for (let i = 0; i < this.previousCount; i++) {
      if (i === rows[next]) {
        next++
        continue
      }
      const st = this.rowStates[slots ? slots[i]! : i]
      if (!st || st.seen < 0) return
      if (st.support === undefined || st.pending) return
      if (st.support === null) continue
      if (!runtime.rest_add(st.motion, i, !!st.stalling, !!rows.length)) return
    }
    return key
  }

  private stationaryStalls(input: FlowStepInput): void {
    const runtime = this.motion.runtime
    const count = runtime.rest_step()
    if (!count) return
    const { slots } = input
    // Read contacts at the deadline since a machine can move against a stationary queue.
    const ready = this.motion.ready(count)
    for (const i of ready) {
      const st = this.rowStates[slots ? slots[i]! : i]!
      const row = this.motion.read(st.motion)
      const from = row[Field.RunFrom]!
      const speed = stallSpeed(input, st.support!)
      if (speed) this.joinStall(input.bodies[i]!, st, from, row[Field.X]!, row[Field.Y]!, row[Field.Z]!, speed, input.touching)
    }
  }

  // A level conveyor run cannot change a drop or tip decision. Keep sampling
  // support history until the first box could need a stall lookup.
  private advanceTravel({ count, slots, bodies, poses, t }: FlowStepInput): boolean {
    if (!this.travel) {
      const rows: BodyState[] = []
      for (let i = 0; i < count; i++) {
        const st = this.rowStates[slots ? slots[i]! : i]
        if (!st || st.seen < 0 || st.id !== bodies[i]!.id || st.pending || st.support !== undefined || !this.motion.runtime.can_travel(st.motion)) return false
        rows.push(st)
      }
      this.travel = { rows, first: Infinity }
    }
    if (t - this.travel.first >= SUPPORT_LOOKUP_AFTER) return false
    const stamp = ++this.stamp
    const rows = this.travel.rows
    let first = Infinity
    for (let i = 0; i < count; i++) {
      const st = rows[i]!
      st.seen = stamp
      first = Math.min(first, this.motion.runtime.travel(st.motion, poses[i * 7]!, poses[i * 7 + 2]!))
    }
    this.travel.first = first
    return true
  }

  /** feed one step */
  step(input: FlowStepInput): void {
    const t = input.t
    const runtime = this.motion.runtime
    runtime.begin(t, t - this.lastT)
    if (input.horizontal && !input.isHeld && !input.removedIds?.length && input.changes
      && this.previousCount === input.count && this.watchingCount === input.count
      && this.poseRevision >= 0 && this.poseRevision + 1 === input.changes.revision && this.advanceTravel(input)) {
      this.poseRevision = input.changes.revision
      this.finishStep(input, t)
      return
    }
    this.travel = undefined
    let moving: readonly number[] | undefined
    if (input.activeRows && !input.changes && input.count === this.previousCount && !input.removedIds?.length
      && !this.supportBacklog && (!input.slots || input.slots.length <= this.rowStates.length)) {
      if (this.resting !== input.activeRows.key) {
        this.resting = this.restingTrails(input.activeRows, input.slots)
      }
      if (this.resting) {
        moving = input.activeRows.rows
        this.stationaryStalls(input)
        if (!moving.length) {
          this.finishStep(input, t)
          return
        }
      }
    } else this.resting = undefined
    const stamp = ++this.stamp
    const { count, bodies, poses } = input
    const isHeld = input.isHeld
    const slots = input.slots
    if (slots && slots.length > this.rowStates.length) this.rowStates = new Array<BodyState | undefined>(slots.length).fill(undefined)
    const rows = this.rowStates
    const watched = this.watchingCount
    const n = moving?.length ?? this.activeRows(input, watched)
    // With just one list, read it directly. Retained watches only compact toward the front.
    const selected = moving ?? (!watched ? input.changes?.rows : !input.changes?.length ? this.watchingRows : this.active)
    this.watchingCount = 0
    this.previousCount = count
    // A large queue can take many steps to settle. Build its schedule
    // once all supports are known, without copying every partial group.
    this.supportBacklog = false
    for (let j = 0; j < n; j++) {
      const i = n === count ? j : selected![j]!
      const b = bodies[i]!
      const o = i * 7
      const x = poses[o]!
      const y = poses[o + 1]!
      const z = poses[o + 2]!
      const slot = slots ? slots[i]! : i
      let st = rows[slot]
      if (st === undefined || st.seen < 0 || st.id !== b.id) {
        st = this.bodies.get(b.id)
        if (slot < rows.length) rows[slot] = st
        else rows.push(st)
      }
      if (st && st.partId !== b.partId) st.partId = b.partId
      const heavy = ((b.caps ?? capsOfKind(b.kind)) & CARGO_CAP_HEAVY) !== 0
      const held = isHeld ? isHeld(b.id) : false
      // On insertion observe returns the new motion slot. Subsequent calls
      // return a bitmask of transitions in this completed step.
      const flags = runtime.observe(st?.motion ?? -1, x, y, z, poses[o + 3]!, poses[o + 4]!, poses[o + 5]!, poses[o + 6]!,
        b.hx, b.hy, b.hz, held, heavy, st?.pending?.t ?? NaN, st?.support === undefined ? -1 : st.support === null ? 0 : 1)
      if (st) {
        st.seen = stamp
        if (flags & Observation.Sleep) continue
      }
      if (input.changes) this.watchingRows[this.watchingCount++] = i
      if (!st) {
        const origin = this.pendingOrigins.get(b.id) ?? null
        if (origin !== null) this.pendingOrigins.delete(b.id)
        st = { id: b.id, kind: b.kind, partId: b.partId, seen: stamp, motion: flags,
          support: undefined, stalling: null, origin, pending: null }
        this.bodies.set(b.id, st)
        rows[slot] = st
        continue
      }

      if (flags & Observation.Confirm) this.emit(st.pending!)
      if (flags & (Observation.Confirm | Observation.Cancel)) st.pending = null
      if (flags & Observation.Drop) {
        const height = this.motion.read(st.motion)[Field.SupportBottom]!
        const over = this.lastOn(st)
        const part = over ?? st.origin ?? undefined
        st.pending = {
          kind: 'dropped',
          product: b.product ?? cargoKindProduct(b.kind),
          t,
          at: [round3(x), round3(y), round3(z)],
          cargo: b.id,
          ...(b.partId ? { cargoPart: b.partId } : {}),
          ...(part ? { part } : {}),
          from: round3(height),
          message: `${this.product(b.id, b.partId, b.kind)} fell to the floor at x ${fmt(x)} z ${fmt(z)} from ${fmt(height)} m${over ? `, last on ${this.label(over)}` : part ? `, from ${this.label(part)} (over no conveyor)` : ''}`,
        }
      }
      if (flags & Observation.Tip) {
        const row = this.motion.read(st.motion)
        const angle = (Math.acos(Math.max(-1, Math.min(1, row[Field.Up]!))) * 180) / Math.PI
        const over = this.layout.conveyors.under(x, z, row[Field.Bottom]!, 0.5)
        const part = over ?? st.origin ?? undefined
        this.emit({
          kind: 'tipped',
          product: b.product ?? cargoKindProduct(b.kind),
          t,
          at: [round3(x), round3(y), round3(z)],
          cargo: b.id,
          ...(b.partId ? { cargoPart: b.partId } : {}),
          ...(part ? { part } : {}),
          angle: Math.round(angle),
          message: `${this.product(b.id, b.partId, b.kind)} tipped past ${TIP_DEG} degrees at x ${fmt(x)} z ${fmt(z)}${over ? ` on ${this.label(over)}` : ''}`,
        })
      }
      if (flags & Observation.Moved) {
        st.support = undefined
        if (st.stalling) this.leaveStall(b.id, st, t)
        continue
      }
      if (flags & Observation.Backlog) this.supportBacklog = true
      if (!(flags & Observation.Speed)) continue
      if (flags & Observation.Lookup) {
        const bottom = this.motion.read(st.motion)[Field.Bottom]!
        st.support = this.layout.conveyors.support(x, z, bottom, SUPPORT_TOL, input.zones)
      }
      if (st.support == null) continue
      const speed = stallSpeed(input, st.support)
      const from = runtime.stall(st.motion, speed !== 0)
      if (speed === 0 && st.stalling) this.leaveStall(b.id, st, t)
      if (!st.stalling && !Number.isNaN(from)) this.joinStall(b, st, from, x, y, z, speed, input.touching)
    }

    if (!slots && rows.length > count) rows.length = count
    // bodies that left without a word (a sink took them, a live edit removed them): their state goes with them
    if (input.removedIds) for (const id of input.removedIds) {
      const st = this.bodies.get(id)
      if (st) this.forget(id, st, t)
      else this.pendingOrigins.delete(id) // spawned and removed before the first sample
    }
    if (this.bodies.size > count) {
      for (const [id, st] of this.bodies) if (st.seen !== stamp) this.forget(id, st, t)
    }
    this.finishStep(input, t)
  }

  private finishStep(input: FlowStepInput, t: number): void {
    // a conveyor's stall ends once it has held no box still for STALL_MERGE_GAP
    if (t - this.firstEmpty >= STALL_MERGE_GAP) {
      this.firstEmpty = Infinity
      for (const ep of this.stalls.values()) {
        if (ep.emptySince === undefined) continue
        if (t - ep.emptySince >= STALL_MERGE_GAP) this.closeStall(ep, ep.emptySince, false)
        else this.firstEmpty = Math.min(this.firstEmpty, ep.emptySince)
      }
    }
    if (input.beamRows) this.stepBeams(input, t)
    this.lastT = t
  }

  /** the run ended at `t`: a stall still going is reported with how long it lasted so far */
  finish(t: number = this.lastT): void {
    for (const ep of [...this.stalls.values()]) this.closeStall(ep, ep.emptySince ?? t, ep.emptySince === undefined)
    for (const f of this.throughs.values()) {
      f.duration = round3(Math.max(0, t - f.t))
      f.ongoing = true
      this.dirty.add(f)
    }
    this.throughs.clear()
    // a box that reached the floor just before the end is on it as far as this run knows
    for (const st of this.bodies.values()) {
      if (st.pending) this.emit(st.pending)
      st.pending = null
    }
  }

  // ---- beams ----------------------------------------------------------------------------------------------------

  private stepBeams(input: FlowStepInput, t: number): void {
    const rows = input.beamRows!
    if (!input.beamParts) {
      for (const [part, row] of rows) if (row.beamHits) this.stepPartBeams(part, row, input, t)
      return
    }
    for (const row of input.beamParts) {
      if (row.partId && row.beamHits) this.stepPartBeams(row.partId, row, input, t)
    }
    for (const [part, since] of this.watching) {
      if (t - since < FLICKER_GAP) continue
      const row = rows.get(part)
      if (row?.beamHits) this.stepPartBeams(part, row, input, t)
      else this.watching.delete(part)
    }
  }

  private stepPartBeams(part: string, row: FlowBeamRow, input: FlowStepInput, t: number): void {
    const links = row.beamHits!
    let earliest = Infinity
    {
      let perPart = this.beams.get(part)
      if (!perPart) this.beams.set(part, (perPart = new Map()))
      const now = row.tags
      for (const link in links) {
        const r = links[link]!
        const cargo = r.hit ? row.beamBoxes?.[link]?.id : undefined
        const s = perPart.get(link)
        if (!s) {
          perPart.set(link, { blocked: r.hit, lastCargo: cargo, clearAt: t, baseline: undefined, toggled: null, last: null })
          continue
        }
        const gap = t - s.clearAt
        const since = s.last && cargo === s.last.cargo ? t - s.last.t : Infinity
        const action = this.motion.runtime.beam(s.blocked, r.hit, s.baseline !== undefined, cargo === s.lastCargo, gap, since)
        s.blocked = r.hit
        if (action === BeamAction.Clear) {
          s.clearAt = t
          s.baseline = this.prevTags.get(part)
          s.toggled = null
          this.noteToggles(s, now)
        } else if (action === BeamAction.Watch) this.noteToggles(s, now)
        else if (action !== BeamAction.Hold) {
          if (action === BeamAction.Flicker || action === BeamAction.Merge) {
            this.noteToggles(s, now)
            this.flicker(part, link, s, gap, t, input.beamPoint?.(part, link, r.distance), cargo, action === BeamAction.Merge)
          }
          s.baseline = undefined
          s.toggled = null
        }
        if (r.hit) s.lastCargo = cargo
        if (s.baseline !== undefined) earliest = Math.min(earliest, s.clearAt)
      }
      if (now) this.prevTags.set(part, now)
    }
    if (earliest < Infinity) this.watching.set(part, earliest)
    else this.watching.delete(part)
  }

  /** the sensor's BOOL tags that differ from what they were before the gap */
  private noteToggles(s: BeamState, now: Readonly<Record<string, number | boolean | string>> | undefined): void {
    const base = s.baseline
    if (!base || !now) return
    for (const k in now) {
      const v = now[k]
      if (typeof v === 'boolean' && typeof base[k] === 'boolean' && base[k] !== v) (s.toggled ??= new Set()).add(k)
    }
  }

  private flicker(part: string, link: string, s: BeamState, gap: number, t: number, at: [number, number, number] | undefined, cargo: number | undefined, merge: boolean): void {
    const toggled = s.toggled ? [...s.toggled].sort() : []
    const last = s.last
    if (last && merge) {
      // the same box rocking in front of the same eye: one record, counted
      last.count = (last.count ?? 1) + 1
      last.gap = Math.max(last.gap ?? 0, round3(gap))
      const merged = new Set([...(last.tags ?? []), ...toggled])
      if (merged.size) last.tags = [...merged].sort()
      last.t = t
      last.message = this.flickerMessage(part, link, last.gap, last.tags ?? [], last.count, cargo)
      this.dirty.add(last)
      return
    }
    s.last = this.emit({
      kind: 'flicker',
      t,
      at: at ? [round3(at[0]), round3(at[1]), round3(at[2])] : (this.layout.positions.get(part) ?? [0, 0, 0]),
      ...(cargo !== undefined ? { cargo } : {}),
      part,
      link,
      gap: round3(gap),
      ...(toggled.length ? { tags: toggled } : {}),
      message: this.flickerMessage(part, link, gap, toggled, 1, cargo),
    })
  }

  private flickerMessage(part: string, link: string, gap: number, tags: readonly string[], count: number, cargo: number | undefined): string {
    const body = cargo === undefined ? undefined : this.bodies.get(cargo)
    const by = cargo === undefined ? '' : ` by ${this.product(cargo, body?.partId, body?.kind)}`
    const what = tags.length ? `; ${tags.join(', ')} toggled` : '; no BOOL tag of the part toggled'
    return `${this.label(part)} beam '${link}' read clear for ${Math.round(gap * 1000)} ms between two blocked periods${by}${count > 1 ? ` (${count} times)` : ''}${what}`
  }

  // ---- stalls ---------------------------------------------------------------------------------------------------

  private joinStall(b: FlowBody, st: BodyState, from: number, x: number, y: number, z: number, speed: number, touching: FlowStepInput['touching']): void {
    const part = st.support!.part
    let ep = this.stalls.get(part)
    if (!ep) {
      const fact = this.emit({
        kind: 'stalled',
        t: from,
        at: [round3(x), round3(y), round3(z)],
        cargo: b.id,
        ...(b.partId ? { cargoPart: b.partId } : {}),
        part,
        boxes: 1,
        speed: round3(speed),
        message: '',
      })
      ep = { part, fact, bodies: new Set(), emptySince: undefined, against: [] }
      this.stalls.set(part, ep)
    }
    ep.bodies.add(b.id)
    ep.emptySince = undefined
    for (const c of touching?.(b.id, part) ?? []) {
      const key = c.link === undefined ? c.part : `${c.part} (${c.link})`
      if (ep.against.some((a) => (a.link === undefined ? a.part : `${a.part} (${a.link})`) === key)) continue
      ep.against.push(c)
      ;(ep.fact.against ??= []).push(key)
    }
    st.stalling = ep
    if (ep.bodies.size > (ep.fact.boxes ?? 0)) ep.fact.boxes = ep.bodies.size
    ep.fact.message = this.stallMessage(ep.fact, ep.against)
    this.dirty.add(ep.fact)
  }

  private leaveStall(id: number, st: BodyState, t: number): void {
    const ep = st.stalling!
    st.stalling = null
    ep.bodies.delete(id)
    if (ep.bodies.size === 0) {
      ep.emptySince = t
      this.firstEmpty = Math.min(this.firstEmpty, t)
    }
  }

  private closeStall(ep: StallEpisode, end: number, ongoing: boolean): void {
    this.stalls.delete(ep.part)
    this.motion.runtime.close_stall(ep.fact.id)
    for (const id of ep.bodies) {
      const st = this.bodies.get(id)
      if (st && st.stalling === ep) st.stalling = null
    }
    const f = ep.fact
    f.duration = round3(Math.max(0, end - f.t))
    if (ongoing) f.ongoing = true
    f.message = this.stallMessage(f, ep.against)
    this.dirty.add(f)
  }

  private stallMessage(f: FlowFact, against: readonly FlowContact[]): string {
    const n = f.boxes ?? 1
    const first = f.cargoName ?? `box ${f.cargo}`
    const who = n > 1 ? `${n} boxes (first ${first})` : first
    const long = f.duration === undefined ? '' : f.ongoing ? ` for ${fmt(f.duration, 1)} s, still at the end of the run` : ` for ${fmt(f.duration, 1)} s`
    const named = against.map((c) => (c.link === undefined ? this.label(c.part) : `${this.label(c.part)} link '${c.link}'`))
    const rest = named.length ? `, against ${named.join(', ')}` : ''
    return `${who} sat still on ${this.label(f.part!)} while it ran (speed ${fmt(f.speed ?? 0)})${rest}${long}`
  }

  // ---- shared ---------------------------------------------------------------------------------------------------

  private forget(id: number, st: BodyState, t: number): void {
    if (st.stalling) this.leaveStall(id, st, t)
    st.seen = -1
    this.motion.runtime.remove_body(st.motion)
    this.bodies.delete(id)
  }

  /** Search the newest part of the trail first, then the last supported position. */
  private lastOn(st: BodyState): string | null {
    const { at, points } = this.motion.trail(st.motion)
    const count = points.length / 3
    for (let i = 0; i < count; i++) {
      const k = ((at - i + count) % count) * 3
      const x = points[k]!
      if (Number.isNaN(x)) break
      const on = this.layout.conveyors.under(x, points[k + 1]!, points[k + 2]!, 0.5)
      if (on) return on
    }
    const row = this.motion.read(st.motion)
    return this.layout.conveyors.under(row[Field.SupportX]!, row[Field.SupportZ]!, row[Field.SupportBottom]!, 0.5)
  }

  private product(id: number, partId: string | null | undefined, kind: number | undefined): string {
    return (partId && this.layout.names.get(partId)) || `${kind === undefined ? 'cargo' : cargoKindName(kind)} ${id}`
  }

  private label(partId: string): string {
    const name = this.layout.names.get(partId)
    return name && name !== partId ? `'${name}' (${partId})` : `'${partId}'`
  }

  private emit(f: Omit<FlowFact, 'id'>): FlowFact {
    const fact: FlowFact = { id: this.nextId++, ...f }
    if (fact.cargo !== undefined) {
      const partId = fact.cargoPart ?? this.bodies.get(fact.cargo)?.partId
      if (partId) {
        fact.cargoPart = partId
        const name = this.layout.names.get(partId)
        if (name) fact.cargoName = name
      }
    }
    if (f.kind !== 'stalled') {
      const action = this.motion.action(fact)
      if (action === EventAction.Log) this.onLog?.(fact)
      if (action === EventAction.Pause) this.hit ??= fact
    }
    if (this.stored.length >= MAX_FACTS) {
      this.overflow++
      return fact // reported nowhere: counted, so a reader knows the list is not the whole run
    }
    this.stored.push(fact)
    this.dirty.add(fact)
    return fact
  }
}

/** Counts by kind, in report order: "2 tipped, 1 flicker" (or "none"). Facts the project's ignore rules match are
 *  counted apart ("3 ignored"), as the Events dock hides them but keeps them. */
export function summarizeFlowFacts(facts: readonly FlowFact[], overflow = 0, ignored?: readonly EventMatch[]): string {
  const counts = new Map<FlowFactKind, number>()
  let muted = 0
  for (const f of facts) {
    if (ignoredEvent(ignored, f)) muted++
    else counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1)
  }
  const parts = FLOW_FACT_KINDS.filter((k) => counts.has(k)).map((k) => `${counts.get(k)} ${k}`)
  if (muted > 0) parts.push(`${muted} ignored`)
  if (overflow > 0) parts.push(`${overflow} more not kept`)
  return parts.length ? parts.join(', ') : 'none'
}

/** One line per fact: `t=12.345s  tipped  box 7 tipped past 40 degrees ... [x, y, z]`, marked when an ignore rule
 *  matches it. */
export function formatFlowFact(f: FlowFact, ignored?: readonly EventMatch[]): string {
  return `t=${f.t.toFixed(3)}s  ${f.kind.padEnd(7)}  ${f.message}  [${f.at.join(', ')}]${ignoredEvent(ignored, f) ? '  (ignored)' : ''}`
}
