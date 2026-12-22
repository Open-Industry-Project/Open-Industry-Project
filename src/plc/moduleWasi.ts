// The WebAssembly System Interface, preview 1, as a controller module sees it (docs/controller-module.md "WASI").
// A toolchain whose runtime is built on WASI (Go, Rust's standard library, C with wasi-libc) imports these even when the
// program never opens a file. Each answer is fixed: nothing reaches a file, the network or the real clock, and the same
// inputs at the same times give the same run.
//
// The clocks read the simulation's time. A wait in poll_oneoff ends at once and moves no time, so a program that
// waits on the clock for something only another scan can do never returns, and the scan limit ends it.

export const WASI_MODULE = 'wasi_snapshot_preview1'

const SUCCESS = 0
const EBADF = 8
const ENOSYS = 52
/** the time of day at simulated time zero: 2000-01-01 00:00:00 UTC */
const EPOCH_NS = 946_684_800_000_000_000n
/** the monotonic clock at simulated time zero. Not zero: Go's runtime refuses a clock that reads zero */
const MONOTONIC_NS = 1_000_000_000n
const CLOCK_REALTIME = 0
const EVENT_CLOCK = 0
/** what is kept of what the module writes, for the text of its fault */
const KEPT = 4096
const SEED = 0x6f6970

export interface WasiHost {
  /** the module's memory, which never grows */
  memory(): DataView
  /** simulated time, in nanoseconds since the module started */
  now(): bigint
}

export interface ModuleWasi {
  /** the function the app gives for `name`: its fixed answer, or ENOSYS */
  provide(name: string): (...a: (number | bigint)[]) => unknown
  /** a new instance: the random numbers start over, and nothing has been written */
  reset(): void
  /** where the random numbers are, to copy the module's state. Given one, they go on from it */
  random(from?: number): number
  /** forget what the module has written, before a call that may fault */
  mark(): void
  /** the first line the module wrote since the mark, for the text of a fault */
  said(): string
}

/** Thrown by proc_exit: the module ended itself. */
export class WasiExit extends Error {}

export function moduleWasi(host: WasiHost): ModuleWasi {
  let seed = SEED
  let written = ''
  const decoder = new TextDecoder('utf-8', { fatal: false })
  const n = (x: number | bigint | undefined): number => Number(x ?? 0)

  const fixed: Readonly<Record<string, (...a: (number | bigint)[]) => unknown>> = {
    clock_time_get: (id, _precision, out) => {
      host.memory().setBigUint64(n(out), (n(id) === CLOCK_REALTIME ? EPOCH_NS : MONOTONIC_NS) + host.now(), true)
      return SUCCESS
    },
    clock_res_get: (_id, out) => {
      host.memory().setBigUint64(n(out), 1n, true)
      return SUCCESS
    },
    random_get: (buf, length) => {
      const m = host.memory()
      // mulberry32, from the same seed on every start
      for (let k = 0; k < n(length); k++) {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        m.setUint8(n(buf) + k, (t ^ (t >>> 14)) >>> 24)
      }
      return SUCCESS
    },
    fd_write: (fd, iovs, count, out) => {
      const m = host.memory()
      if (n(fd) !== 1 && n(fd) !== 2) return EBADF
      let total = 0
      for (let k = 0; k < n(count); k++) {
        const at = m.getUint32(n(iovs) + 8 * k, true)
        const length = m.getUint32(n(iovs) + 8 * k + 4, true)
        if (written.length < KEPT) written += decoder.decode(new Uint8Array(m.buffer, at, Math.min(length, KEPT)))
        total += length
      }
      m.setUint32(n(out), total, true)
      return SUCCESS
    },
    poll_oneoff: (subs, events, count, out) => {
      const m = host.memory()
      for (let k = 0; k < n(count); k++) {
        const s = n(subs) + 48 * k
        const e = n(events) + 32 * k
        const tag = m.getUint8(s + 8)
        m.setBigUint64(e, m.getBigUint64(s, true), true)
        m.setUint16(e + 8, tag === EVENT_CLOCK ? SUCCESS : EBADF, true)
        m.setUint8(e + 10, tag)
      }
      m.setUint32(n(out), n(count), true)
      return SUCCESS
    },
    proc_exit: (code) => {
      throw new WasiExit(`the program ended with exit code ${n(code)}`)
    },
    args_sizes_get: (count, size) => zeroes(count, size),
    environ_sizes_get: (count, size) => zeroes(count, size),
    args_get: () => SUCCESS,
    environ_get: () => SUCCESS,
    sched_yield: () => SUCCESS,
    // no folder is open to the module
    fd_prestat_get: () => EBADF,
  }
  const zeroes = (a: number | bigint | undefined, b: number | bigint | undefined): number => {
    const m = host.memory()
    m.setUint32(n(a), 0, true)
    m.setUint32(n(b), 0, true)
    return SUCCESS
  }
  const unsupported = (): number => ENOSYS

  return {
    provide: (name) => (Object.hasOwn(fixed, name) ? fixed[name]! : unsupported),
    reset: () => {
      seed = SEED
      written = ''
    },
    random: (from) => (from === undefined ? seed : (seed = from | 0)),
    mark: () => {
      written = ''
    },
    said: () => (written.split('\n').find((line) => line.trim() !== '') ?? '').trim().slice(0, 200),
  }
}
