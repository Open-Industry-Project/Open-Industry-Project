import { coreWasmModule } from '../wasmStore'
import { FLOW_FACT_KINDS, ignoredEvent, type EventBreakpoint, type FlowFactKind } from './eventRules'
import type { FlowBreakpoints, FlowFact } from './flowFacts'

declare const WebAssembly: {
  Instance: new (module: object) => { exports: unknown }
}

interface WasmFlow {
  begin(t: number, dt: number): void
  observe(slot: number, x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number,
    hx: number, hy: number, hz: number, held: boolean, heavy: boolean, pending: number, support: number): number
  remove_body(slot: number): void
  stall(slot: number, running: boolean): number
  can_travel(slot: number): number
  travel(slot: number, x: number, z: number): number
  rest_begin(): void
  rest_add(slot: number, row: number, stalling: boolean, partial: boolean): number
  rest_step(): number
  beam(blocked: boolean, hit: boolean, baseline: boolean, same: boolean, gap: number, since: number): number
  through(openDepth: number, depth: number, since: number): number
  watch_events(kinds: number, stallSeconds: number): void
  repeat_event(kind: number, part: number, link: number, anyLink: boolean,
    product: number, logOnly: boolean, once: number): void
  event_action(kind: number, part: number, link: number, product: number,
    stall: number, elapsed: number, active: boolean): EventAction
  close_stall(id: number): void
  event_consumed(once: number, stall: number): number
  restore_consumed(once: number, stall: number): void

  memory: { buffer: ArrayBuffer }
  rest_ready(): number
  body(slot: number): number
  arena(): number
  byte_len(): number
  reserve(bytes: number): void
  restored(): void
}

export const enum Observation { Sleep = 1, Confirm = 2, Cancel = 4, Drop = 8, Tip = 16, Moved = 32, Lookup = 64, Speed = 128, Backlog = 256 }
export const enum BeamAction { Hold, Clear, Watch, Forget, Flicker, Merge }
export const enum ContactAction { Hold, Deeper, Merge, Start }
export const enum EventAction { None, Pause, Log }
export const enum Field { X, Y, Z, Bottom, Up, SupportX, SupportZ, SupportBottom, TrailTime, RunFrom }

function instance() {
  return new WebAssembly.Instance(coreWasmModule('flow')).exports as WasmFlow
}

function bit(kind: FlowFactKind) { return 1 << FLOW_FACT_KINDS.indexOf(kind) }
const STALLED = bit('stalled')

/** Only read a body for a support query, deadline or event. JS references
 * never point into the arena across insertions, growth or checkpoint restore. */
export class FlowMotion {
  readonly runtime = instance()
  private watched = 0
  private readonly symbols = new Map<string, number>()
  private readonly once = new WeakMap<EventBreakpoint, number>()
  private nextOnce = 1
  private rules: FlowBreakpoints = { kinds: [], stallSeconds: 3 }

  private onceSlot(rule: EventBreakpoint): number {
    if (!this.once.has(rule)) this.once.set(rule, this.nextOnce++)
    return this.once.get(rule)!
  }

  get breakpoints() { return this.rules }
  set breakpoints(config: FlowBreakpoints) {
    this.rules = config
    this.symbols.clear()
    // Only rule strings need IDs. Unrelated event names never grow the table.
    const intern = (value?: string) => {
      if (value === undefined) return 0
      if (!this.symbols.has(value)) this.symbols.set(value, this.symbols.size + 1)
      return this.symbols.get(value)!
    }
    this.watched = config.kinds.reduce((mask, kind) => mask | bit(kind), 0)
    this.runtime.watch_events(this.watched, config.stallSeconds)
    for (const rule of config.repeats ?? []) {
      if (rule.disabled) continue
      const kind = bit(rule.kind)
      this.watched |= kind
      this.runtime.repeat_event(kind, intern(rule.part), intern(rule.link), !!rule.anyLink,
        intern(rule.productId || undefined), !!rule.logOnly, rule.once ? this.onceSlot(rule) : 0)
    }
  }

  get watchesStalls() { return !!(this.watched & STALLED) }

  /** Keep fired rules by identity within the saved configuration. A new
   * tracker assigns fresh slots and replacement rules start armed. */
  eventState(stalls: Iterable<{ fact: FlowFact }>) {
    const fired = this.rules.repeats?.filter(rule => {
      const slot = this.once.get(rule)
      return slot !== undefined && this.runtime.event_consumed(slot, 0)
    })
    const stopped: number[] = []
    for (const { fact } of stalls) if (this.runtime.event_consumed(0, fact.id)) stopped.push(fact.id)
    return { rules: this.rules, fired, stopped }
  }

  restoreEvents(state: ReturnType<FlowMotion['eventState']>) {
    this.breakpoints = state.rules
    for (const rule of state.fired ?? []) this.runtime.restore_consumed(this.onceSlot(rule), 0)
    for (const id of state.stopped) this.runtime.restore_consumed(0, id)
  }

  private symbol(value?: string) {
    return value === undefined ? 0 : this.symbols.get(value) ?? -1
  }

  action(fact: FlowFact, stall = 0, elapsed = 0, active = true) {
    if (!this.watched) return EventAction.None
    const kind = bit(fact.kind)
    if (!(this.watched & kind) || ignoredEvent(this.rules.ignored, fact)) return EventAction.None
    return this.runtime.event_action(kind, this.symbol(fact.part), this.symbol(fact.link), this.symbol(fact.product),
      stall, elapsed, active)
  }

  /** Borrow the next twelve observation fields until the next read. */
  read(slot: number) {
    const runtime = this.runtime
    return new Float64Array(runtime.memory.buffer, runtime.body(slot), 12)
  }

  trail(slot: number) {
    const runtime = this.runtime
    const ptr = runtime.body(slot) + 15 * 8 + 2 * 4
    const { buffer } = runtime.memory
    return { at: new Uint32Array(buffer, ptr, 1)[0]!, points: new Float32Array(buffer, ptr + 4, 15) }
  }

  ready(count: number) {
    const runtime = this.runtime
    return new Uint32Array(runtime.memory.buffer, runtime.rest_ready(), count)
  }

  private bytes(wasm: WasmFlow) {
    return new Uint8Array(wasm.memory.buffer, wasm.arena(), wasm.byte_len())
  }

  snapshot() {
    return this.bytes(this.runtime).slice()
  }

  restore(bytes: Uint8Array) {
    const runtime = this.runtime
    runtime.reserve(bytes.length)
    this.bytes(runtime).set(bytes)
    runtime.restored()
  }
}
