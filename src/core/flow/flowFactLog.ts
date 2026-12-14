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
import { ignoredEvent } from './eventRules'
import type { BreakpointHit, EventMatch, FlowBreakpoints, FlowFact } from './flowFacts'

export interface SessionBreakpoints extends Omit<FlowBreakpoints, 'ignored'> {
  repeats?: readonly (EventMatch & { disabled?: boolean })[]
  setByAgent?: readonly BreakpointHit['kind'][]
  variableLabel?: string
  zoneLabel?: string
  variableDisabled?: boolean
  zoneDisabled?: boolean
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
  accept(facts: readonly FlowFact[], overflow = 0, hit?: BreakpointHit, pausedAt?: number): void {
    if (!facts.length && overflow === this.overflow && !hit) return
    this.overflow = overflow
    if (hit) {
      this.lastHit = hit
      this.pause = pausedAt === undefined ? undefined : { hit, time: pausedAt, rules: this.breakpoints }
    }
    for (const f of facts) this.byId.set(f.id, f)
    this.bump()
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
    return {
      kinds: b.kinds.filter(kind => !ignoredEvent(this.rules, { kind })), stallSeconds: b.stallSeconds,
      ...(this.rules?.length ? { ignored: this.rules } : {}),
      variable: b.variableDisabled ? undefined : b.variable,
      zone: b.zoneDisabled ? undefined : b.zone,
      repeats: b.repeats?.filter(rule => !rule.disabled && !ignoredEvent(this.rules, rule)),
    }
  }

  get activeCount(): number {
    const { kinds, variable, zone, repeats } = this.activeBreakpoints
    return kinds.length + Number(!!variable) + Number(!!zone) + (repeats?.length ?? 0)
  }

  configure(config: SessionBreakpoints): void {
    this.breakpoints = config
    this.bump()
  }

  /** A new run clears events and keeps the session breakpoints. */
  clear(): void {
    if (!this.byId.size && !this.lastHit && !this.overflow) return
    this.pause = undefined
    this.lastHit = undefined
    this.overflow = 0
    this.byId.clear()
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
