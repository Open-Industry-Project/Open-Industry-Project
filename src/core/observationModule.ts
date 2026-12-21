import type { WatchValue } from './watchTable'
import { coreWasmModule } from './wasmStore'

declare const WebAssembly: {
  Instance: new (module: object) => { exports: unknown }
}

interface Observer {
  init(count: number): void
  write(slot: number, type: number, n: number): void

  begin_rules(): void
  add_rule(previous: number, type: number, slot: number, deadline: number, hold: number, log: boolean, once: boolean): void
  instruction(op: number, slot: number): void
  reset_edges(): void
  monitor(time: number): number
  hit_rule(index: number): number
  hit_time(index: number): number
  before_kind(index: number): number
  before_value(index: number): number

  check(mode: number, op: number, left: number, right: number, tags: number, upper: number, tolerance: number,
    from: number, to: number, min: number, max: number): void
  needs_names(): number
  sample(time: number): number
  evidence(index: number): number

  enqueue(phase: number, time: number, id: number): void
  prepare(phase: number): void
  due(phase: number, time: number): number
  cursor(phase: number): number
  seek(phase: number, cursor: number): void
  steps(duration: number, hz: number): number
  first_step(at: number, hz: number): number
  active(time: number, from: number, until: number): number

  memory: { buffer: ArrayBuffer }
  text_buffer(len: number): number
  before_text(index: number): number
  results(duration: number): number
  restore_checks(): void
}

export function observer(): Observer {
  return new WebAssembly.Instance(coreWasmModule('observations')).exports as Observer
}

export function writeSample(wasm: Observer, slot: number, value?: WatchValue) {
  if (typeof value === 'string') {
    const ptr = wasm.text_buffer(value.length)
    const units = new Uint16Array(wasm.memory.buffer, ptr, value.length)
    for (let i = 0; i < units.length; i++) units[i] = value.charCodeAt(i)
    wasm.write(slot, 3, 0)
  } else if (typeof value === 'number') wasm.write(slot, 2, value)
  else if (typeof value === 'boolean') wasm.write(slot, 1, Number(value))
  else wasm.write(slot, 0, 0)
}

export function beforeValue(wasm: Observer, hit: number): WatchValue | undefined {
  const n = wasm.before_value(hit)
  switch (wasm.before_kind(hit)) {
    case 1: return !!n
    case 2: return n
    case 3: {
      const units = new Uint16Array(wasm.memory.buffer, wasm.before_text(hit), n)
      let text = ''
      for (let i = 0; i < units.length; i += 4096) text += String.fromCharCode(...units.subarray(i, i + 4096))
      return text
    }
  }
}

export function resultRows(runtime: Observer, duration: number, size: number) {
  const ptr = runtime.results(duration)
  return new Float64Array(runtime.memory.buffer, ptr, size)
}

export function restoreRows(runtime: Observer, rows: Float64Array) {
  resultRows(runtime, NaN, rows.length).set(rows)
  runtime.restore_checks()
}

let timing: Observer | undefined
export function testTiming() {
  return timing ??= observer()
}

export const phase = { input: 0, fault: 1, use: 2, action: 3 } as const

export class TestSchedule {
  private readonly wasm = observer()

  queue(kind: number, events: readonly { at: number }[]) {
    events.forEach((event, i) => this.wasm.enqueue(kind, event.at, i))
    this.wasm.prepare(kind)
  }

  due(kind: number, time: number) {
    return this.wasm.due(kind, time)
  }

  capture() {
    const cursors = Object.values(phase).map(kind => this.wasm.cursor(kind))
    return (target: TestSchedule) => cursors.forEach((cursor, i) => target.wasm.seek(i, cursor))
  }
}
