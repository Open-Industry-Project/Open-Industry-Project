// The main thread's record of the current run's flow facts (core/flow/flowFacts.ts): the latest record per fact id, as the
// sim worker posted them, with a change counter a view can subscribe to.
//
// Modelled on the runtime part-diagnostics channel (core/parts/partDiagnostics.ts), with two differences. It is an object,
// owned by the SimClient that feeds it, not module state: facts belong to one run of one world. And a listener fires
// once per batch (one posted frame that carried facts), never per frame: the worker attaches facts to a frame only
// when its steps produced or updated one, so a run with nothing to report never wakes a view at all.
//
// Lifetime: kept after Stop, like a part's runtime diagnostics, so the run can be read once it is over; cleared when
// the next run starts.
import { ignoredEvent, matchesEvent, sameBreakpoint, type EventBreakpoint } from './eventRules'
import { zoneKey } from './flowFacts'
import type { BreakpointHit, EventMatch, FlowBreakpoints, FlowFact } from './flowFacts'

export interface BreakpointRequest {
  key?: string
  part?: string
  mode?: 'change' | 'rise' | 'fall'
}

export interface SessionBreakpoints extends Omit<FlowBreakpoints, 'ignored'> {
  suspended?: boolean
  repeats?: readonly EventBreakpoint[]
  /** Event kinds, condition ids and zone keys that belong only to this session. */
  setByAgent?: readonly string[]
}

export function repeatKey(rule: EventBreakpoint): string {
  return JSON.stringify([rule.kind, rule.part, rule.link, rule.anyLink, rule.productId])
}

export class FlowFactLog {
  private readonly byId = new Map<number, FlowFact>()
  private readonly listeners = new Set<() => void>()
  private revision = 0
  private snapshotRev = -1
  private snapshot: readonly FlowFact[] = []
  private visible: readonly FlowFact[] = []
  private rules?: readonly EventMatch[]
  private includeIgnored = false

  readonly markers: { time: number; hit: BreakpointHit; logOnly?: boolean }[] = []
  /** Physical hits already have a row in shown(), subject to the project's ignore rules. */
  standaloneHits() {
    return this.markers.flatMap(({ hit }) => 'id' in hit ? [] : [hit])
  }

  private readonly hits = new Map<string, number>()
  breakpointTarget?: BreakpointRequest

  hitCount(key: string): number {
    return this.hits.get(key) ?? 0
  }

  private count(key: string) {
    this.hits.set(key, this.hitCount(key) + 1)
  }

  requestBreakpoint(target: BreakpointRequest): void {
    this.breakpointTarget = target
    this.bump()
  }

  get ignored(): readonly EventMatch[] | undefined { return this.rules }
  get showIgnored(): boolean { return this.includeIgnored }

  setIgnored(rules?: readonly EventMatch[]): void {
    if (rules === this.rules) return
    this.rules = rules
    if (!rules?.length) this.includeIgnored = false
    this.bump()
  }

  showIgnoredEvents(show: boolean): void {
    this.includeIgnored = show
    this.bump()
  }

  /** The dock and replay share one filtered view. Agents and exports can still read all(). */
  shown(): readonly FlowFact[] {
    this.all()
    return this.includeIgnored ? this.snapshot : this.visible
  }

  /** Take a batch from one posted frame: a fact seen before (a stall that ended, a flicker that repeated) replaces
   *  its earlier record. Notifies once for the batch, including changes to overflow or a breakpoint. */
  accept(facts: readonly FlowFact[], overflow = 0, hit?: BreakpointHit, pausedAt?: number,
    logged?: readonly { hit: BreakpointHit; time: number }[]): void {
    if (!facts.length && overflow === this.overflow && !hit && !logged?.length) return
    this.overflow = overflow
    if (logged) for (const entry of logged) this.recordHit(entry.hit, entry.time, true)
    if (hit) this.recordHit(hit, pausedAt, false)
    if (this.markers.length > 2000) this.markers.splice(0, this.markers.length - 2000)
    for (const f of facts) this.byId.set(f.id, f)
    this.bump()
  }

  private recordHit(hit: BreakpointHit, time: number | undefined, logOnly: boolean): void {
    this.lastHit = hit
    if (time !== undefined) this.markers.push({ hit, time, logOnly })
    if (hit.kind === 'condition') this.count(hit.rule.id)
    else if (hit.kind === 'zone') this.count(hit.zoneKey)
    else {
      if (this.breakpoints.kinds.includes(hit.kind)) this.count(hit.kind)
      for (const rule of this.breakpoints.repeats ?? []) {
        if (matchesEvent(rule, hit)) {
          this.count(repeatKey(rule))
        }
      }
    }
    if (!logOnly) this.pause = time === undefined ? undefined : { hit, time, rules: this.breakpoints }
    if (hit.kind !== 'condition' && hit.kind !== 'zone'
      && this.breakpoints.repeats?.some(r => r.once && matchesEvent(r, hit))) {
      this.breakpoints = { ...this.breakpoints, repeats: this.breakpoints.repeats.map(
        r => r.once && matchesEvent(r, hit) ? { ...r, disabled: true } : r) }
    }
    if (hit.kind === 'condition' && hit.rule.once) {
      this.breakpoints = { ...this.breakpoints, conditions: this.breakpoints.conditions?.map(
        r => r.id === hit.rule.id ? { ...r, disabled: true } : r) }
    }
  }

  overflow = 0
  lastHit?: BreakpointHit
  pause?: { hit: BreakpointHit; time: number; rules: SessionBreakpoints }

  /** Keep the last hit for reports after the operator leaves this pause. */
  clearPause(): void {
    if (!this.pause) return
    this.pause = undefined
    this.bump()
  }

  breakpoints: SessionBreakpoints = { kinds: [], stallSeconds: 3 }

  /** Keep disabled rules available for review without sampling them in the worker. */
  get activeBreakpoints(): FlowBreakpoints {
    const b = this.breakpoints
    if (b.suspended) return { kinds: [], stallSeconds: b.stallSeconds, ignored: this.rules }
    return {
      kinds: b.kinds.filter(kind => !ignoredEvent(this.rules, { kind })), stallSeconds: b.stallSeconds,
      ...(this.rules?.length ? { ignored: this.rules } : {}),
      conditions: b.conditions?.filter(r => !r.disabled),
      zones: b.zones?.filter(z => !z.disabled),
      repeats: b.repeats?.filter(rule => !rule.disabled && !ignoredEvent(this.rules, rule)),
    }
  }

  get activeCount(): number {
    const { kinds, zones, repeats, conditions } = this.activeBreakpoints
    return (zones?.length ?? 0) + (conditions?.length ?? 0) + kinds.length + (repeats?.length ?? 0)
  }

  configure(config: SessionBreakpoints): void {
    const previous = this.breakpoints
    for (const zone of previous.zones ?? []) {
      if (!config.zones?.some(z => zoneKey(z) === zoneKey(zone))) this.hits.delete(zoneKey(zone))
    }
    for (const rule of previous.conditions ?? []) {
      if (!config.conditions?.some(r => r.id === rule.id)) this.hits.delete(rule.id)
    }
    for (const rule of previous.repeats ?? []) {
      if (!config.repeats?.some(r => sameBreakpoint(rule, r))) this.hits.delete(repeatKey(rule))
    }
    this.breakpoints = config
    this.bump()
  }

  /** A new run clears events and keeps the session breakpoints. */
  clear(): void {
    if (!this.byId.size && !this.lastHit && !this.overflow) return
    this.markers.length = 0
    this.hits.clear()
    this.pause = undefined
    this.lastHit = undefined
    this.overflow = 0
    this.byId.clear()
    this.bump()
  }

  /** The run went back to `time` with these facts. Breakpoints stay as the operator set them. */
  rewind(facts: readonly FlowFact[], time: number, overflow = this.overflow): void {
    this.byId.clear()
    for (const f of facts) this.byId.set(f.id, f)
    const kept = this.markers.filter(m => m.time <= time)
    this.markers.length = 0
    this.hits.clear()
    this.lastHit = this.pause = undefined
    const { breakpoints } = this
    for (const { hit, time, logOnly } of kept) this.recordHit(hit, time, !!logOnly)
    this.breakpoints = breakpoints
    this.pause = undefined
    this.overflow = overflow
    this.bump()
  }

  /** Every fact, oldest id first: a stable array reference until the log changes, so a memo can key on it. */
  all(): readonly FlowFact[] {
    if (this.snapshotRev !== this.revision) {
      this.snapshot = [...this.byId.values()]
      this.visible = this.rules?.length ? this.snapshot.filter(f => !ignoredEvent(this.rules, f)) : this.snapshot
      this.snapshotRev = this.revision
    }
    return this.snapshot
  }

  get size(): number {
    return this.byId.size
  }

  /** The latest record of one fact. */
  get(id: number): FlowFact | undefined {
    return this.byId.get(id)
  }

  /** Monotonic change counter: the `getSnapshot` of a React external-store subscription. */
  rev(): number {
    return this.revision
  }

  /** Called after each change (a batch accepted, a clear). Returns the unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private bump(): void {
    this.revision++
    for (const fn of this.listeners) fn()
  }
}
