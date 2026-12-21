import { runtimeInstance } from '../core/runtimeModule'

type Tick = (index: number, dt: number, release: number, behind: number) => number

export interface Clock {
  configure(rows: Float64Array): void
  setPeriod(seconds: number): void
  advance(seconds: number, tick: Tick): number
  reset(): void
  timing(): Float64Array
  restore(timing: Float64Array): void
  scansRun(): number
  overruns(): number
}

interface Wasm {
  memory: WebAssembly.Memory
  plc_init(period: number, max: number): number
  plc_rows(length: number): number
  plc_configure(): number
  plc_set_period(seconds: number): number
  plc_advance(seconds: number): number
  plc_reset(): void
  plc_timing(): number
  plc_restore(): number
  plc_scans_run(): number
  plc_overruns(): number
}

/** Each controller owns a clock. Only a configuration or a checkpoint copies an array. */
export function taskClock(period: number, max: number, tick: Tick): Clock {

  const wasm = runtimeInstance({ plc_tick: tick }) as Wasm
  if (!wasm.plc_init(period, max)) throw Error('Invalid PLC clock settings')
  const rows = (length: number) => {
    const offset = wasm.plc_rows(length)
    return new Float64Array(wasm.memory.buffer, offset, length)
  }
  return {
    configure(plan) {
      rows(plan.length).set(plan)
      if (!wasm.plc_configure()) throw Error('Invalid PLC task configuration')
    },
    setPeriod(seconds) {
      if (!wasm.plc_set_period(seconds)) throw Error('Invalid PLC period')
    },
    advance: wasm.plc_advance,
    reset: wasm.plc_reset,
    timing: () => rows(wasm.plc_timing()).slice(),
    restore(timing) {
      rows(timing.length).set(timing)
      if (!wasm.plc_restore()) throw Error('Invalid PLC timing')
    },
    scansRun: wasm.plc_scans_run,
    overruns: wasm.plc_overruns,
  }
}
