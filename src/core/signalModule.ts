import { coreWasmModule } from './wasmStore'

declare const WebAssembly: {
  Instance: new (module: object) => { exports: unknown }
}

export interface PartRuntime {
  memory: { buffer: ArrayBuffer }
  schedule_resize(count: number): void
  schedule_reset(): void
  schedule_select(row: number, active: boolean, counting: boolean): void
  schedule_counting(row: number): number
  schedule_next(start: number): number
  schedule_bind(count: number): number
  schedule_batch(start: number): number
  schedule_work(): number
  schedule_drive_buffer(len: number): number
  schedule_drive_update(bind: boolean, len: number): void
  schedule_drive_finish(): void
  schedule_world_buffer(words: number): number
  schedule_world_tick(count: number): number
  schedule_world_finish(): void
  schedule_commands(words: number): number
  schedule_commit(count: number, dt: number): boolean
  clock_create(seconds: number, period: number, deadline: number): number
  clock_remove(slot: number): void
  clock_time(slot: number): number
  clock_deadline(slot: number, deadline: number): void
  clock_unbound(seconds: number, dt: number, period: number): number
  clock_advance(dt: number): number
  clock_due(): number
}

export interface ReactionRuntime {
  reaction_create(): number
  reaction_release(slot: number): void
  reaction_note(slot: number, idle: boolean, speeds: boolean, details: boolean, mix: boolean): number
  reaction_wake(slot: number): void
  reaction_stable(slot: number, tags: boolean, driven: boolean, speeds: boolean, pose: boolean): number
  reaction_sense(feedback: number, previous: number, plain: boolean, emitters: number, cached: number,
    hadBeams: boolean, arrivals: boolean, clear: boolean): number
  reaction_check(slot: number, stable: boolean, wake: boolean, used: boolean, weight: boolean,
    mix: boolean, sameBeams: boolean, presenceChanged: boolean): number
  reaction_value(slot: number, record: boolean, key: number, value: number): void
  reaction_clear_beams(slot: number): void
  reaction_beam(slot: number, record: boolean, key: number, hit: boolean, distance: number,
    r: number, g: number, b: number, sameMarks: boolean): void
  reaction_finish(slot: number): number
  reaction_park(slot: number, mobile: boolean, grips: boolean, bounded: boolean): number
  reaction_begin(calm: boolean, driven: boolean, layout: boolean, sense: number, previous: number, speeds: boolean): number
}

export interface TravelRuntime {
  travel_create(odo: number, since: number, speed: number, pitch: number, pulse: boolean): number
  travel_release(slot: number): void
  travel_stop(slot: number): void
  travel_advance(slot: number, dt: number): number
  travel_command(slot: number, dt: number, speed: number, pitch: number): number
  travel_speed(slot: number): number
  travel_pitch(slot: number): number
  travel_odo(slot: number): number
  travel_since(slot: number): number
  travel_pulse(slot: number): number
}

interface Signals extends PartRuntime, TravelRuntime, ReactionRuntime {
  init(count: number): void
  kinds(): number
  numbers(): number
  pending_kinds(): number
  pending_numbers(): number
  changed(): number
  revision(): number
  write(slot: number, kind: number, value: number): void
  scatter(count: number): boolean
  latch(initial: boolean): number
  watch(slot: number, row: number): void
  forget(row: number): void
  collect(slot: number): number
  ready(): number
}

function instance() {
  return new WebAssembly.Instance(coreWasmModule('signals')).exports as Signals
}

export function signalInstance(): unknown { return instance() }

export function partRuntime(): PartRuntime { return instance() }
export function reactionRuntime(): ReactionRuntime { return instance() }
export function travelRuntime(): TravelRuntime { return instance() }
export function clockRuntime(): Pick<PartRuntime, 'clock_unbound'> { return instance() }

/** No further allocation after init. Readers can borrow columns across scans. */
export function signalColumns(count: number) {
  const wasm = instance()
  wasm.init(count)
  const { buffer } = wasm.memory
  return {
    runtime: wasm,
    kinds: new Uint8Array(buffer, wasm.kinds(), count),
    numbers: new Float64Array(buffer, wasm.numbers(), count),
    pendingKinds: new Uint8Array(buffer, wasm.pending_kinds(), count),
    pendingNumbers: new Float64Array(buffer, wasm.pending_numbers(), count),
    changed: new Uint32Array(buffer, wasm.changed(), count),
  }
}

/** Subscriber lists grow and shrink independently of the signal image. */
export class SignalSubscriptions {
  private readers?: Signals
  private rows?: Uint32Array

  clear() { this.readers = this.rows = undefined }

  watch(slot: number, row: number) {
    if (slot < 0) return
    this.readers ??= instance()
    this.readers.watch(slot, row)
  }

  forget(row: number) { this.readers?.forget(row) }

  /** A borrowed list valid through any number of calls to forget. */
  matching(slot: number) {
    const readers = this.readers
    if (!readers) return
    const count = readers.collect(slot)
    if (!count) return
    const ptr = readers.ready()
    if (this.rows?.length === count && this.rows.byteOffset === ptr) return this.rows
    return this.rows = new Uint32Array(readers.memory.buffer, ptr, count)
  }
}
