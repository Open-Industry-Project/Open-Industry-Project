// Fixed-timestep driver for the PLC scan cycle. A real PLC solves its program on a steady cycle time (a "task
// interval"), so timers (TON/TOF), edge blocks (R_TRIG/F_TRIG) and counters must tick at a rate that does not
// wobble with whatever loop drives the scan.
//
// The classic fixed-timestep accumulator (the physics worker's shape, sim/worker.ts): elapsed time handed to
// `advance` is drained in fixed `period`-sized scans, each advancing the program by exactly `dt`. The production
// driver is sim/plcHost.ts, feeding the fixed physics step dt (sim time, so the interleave is deterministic). Fed
// wall-clock deltas it tracks real time instead, which is why the catch-up/shed machinery guards against janky deltas.
//
// A CONFIGURATION's tasks each get an accumulator (`TaskScheduler`). Scans one `advance` makes due run in release
// order (furthest past due first), then priority (IEC: 0 is the highest), then declaration order. A scan takes no sim
// time, so no task interrupts another mid-scan and the interleaving is fixed by the periods. The step task runs
// once per advance, after every periodic scan, because IEC gives it the lowest priority.
//
// Phase: a periodic task's first scan comes due one full period after the start, not at it. IEC does not say which;
// MATIEC releases every task at tick 0, so its oracle harness numbers ticks from 1 to line the two up
// (src/plc/oracleShape.ts).
//
// The single concern here is *cadence*. Reading inputs, solving, and writing outputs (the
// process image) is the Scannable's job - `SimController` is the production one.

import { DEFAULT_SCAN_PERIOD_SEC, DEFAULT_MAX_CATCHUP_SCANS } from './scanSettings'
import { taskClock } from './taskClock'
import type { TaskInfo, TaskRelease } from './types'

/** A unit that can execute exactly one PLC scan cycle, advancing its internal clock by
 *  `dt` seconds. `SimController.tick` is the production implementation. */
export interface Scannable {
  tick(dt: number): unknown
}

/** A unit a {@link TaskScheduler} can drive: a program with no tasks scans through `tick` on the
 *  scheduler's own period; a controller with tasks scans each one through `tickTask`. */
export interface Schedulable extends Scannable {
  readonly tasks: readonly TaskInfo[]
  tickTask(index: number, dt: number, release?: TaskRelease): unknown
  /** whether the last `tickTask` of `index` ran it (CompiledProgram.taskRan); absent when each one does */
  taskRan?(index: number): boolean
}

export { DEFAULT_MAX_CATCHUP_SCANS, DEFAULT_SCAN_HZ, DEFAULT_SCAN_MS, DEFAULT_SCAN_PERIOD_SEC } from './scanSettings'

/** How many *consecutive* frames must shed backlog before it is reported as a task overrun.
 *  A single isolated shed is almost always a one-off render-frame hitch that has nothing to
 *  do with PLC solve time - selecting a part compiles its selection-outline pipeline for one
 *  frame, a GC pause, opening a dock - and must not raise the "raise your scan time" alarm.
 *  A *sustained* run of sheds is the real thing: the logic can't hold the period (the design's
 *  own rule - "sustained overrun is the only case that matters", see DEVICE-IO.md). Genuine
 *  overload sheds every frame, so this small threshold still surfaces it within a few frames. */
export const OVERRUN_SUSTAIN_FRAMES = 3

const releases = [undefined, 'periodic', 'both', 'sample'] as const

function taskRows(tasks: readonly TaskInfo[]) {
  const rows = new Float64Array(tasks.length * 4)
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!
    const row = i * 4
    rows[row] = task.kind === 'periodic' ? 0 : task.kind === 'event' ? 1 : 2
    rows[row + 1] = task.periodSec
    rows[row + 2] = task.priority
    rows[row + 3] = task.trigger ? 1 : 0
  }
  return rows
}

export interface ScanResult {
  /** fixed-period scans executed this advance (0 when too little time has accrued yet) */
  scans: number
  /** true when the catch-up clamp fired and the unscanned backlog was shed this advance - the
   *  mechanical per-frame event that bounds catch-up. Distinct from a *reported* task overrun,
   *  which the {@link TaskScheduler.overruns} telemetry only counts once shedding is sustained
   *  across {@link OVERRUN_SUSTAIN_FRAMES} frames (a lone shed is a one-off hitch, not the
   *  PLC failing to keep up). */
  overrun: boolean
}

/**
 * Drives a {@link Schedulable} from variable-length time deltas: its one program at a fixed scan
 * period, or each of its tasks at its own. Call {@link advance} once per step (or frame) with the
 * elapsed seconds; it runs however many whole scans the accumulated time covers, each with the
 * scanned task's constant period as its `dt`.
 */
export class TaskScheduler {
  readonly #clock: ReturnType<typeof taskClock>
  /** A trace can attach between advances without resetting the release clock. */
  onScan?: (behind: number) => void
  #period: number
  #tasks?: readonly TaskInfo[]
  #exception: unknown
  #running = false

  captureTiming() {
    const timing = this.#idle().timing()
    return (fresh: TaskScheduler) => fresh.#idle().restore(timing)
  }

  constructor(
    private readonly target: Schedulable,
    opts: {
      periodSec?: number
      maxCatchUp?: number
      /** called after each periodic scan with how long (s) before the end of the time `advance` was handed that
       *  scan was released, so a reader can say when within a step each scan ran. Not after an event or step task,
       *  which runs once at the end of the step. */
      onScan?: (behind: number) => void
    } = {},
  ) {
    this.#period = opts.periodSec ?? DEFAULT_SCAN_PERIOD_SEC
    const max = opts.maxCatchUp ?? DEFAULT_MAX_CATCHUP_SCANS
    if (!Number.isInteger(max) || max < 1 || max > 0xffffffff) throw Error('Invalid PLC catch-up limit')
    this.onScan = opts.onScan
    this.#clock = taskClock(this.#period, max, this.#tick)
  }

  // A thrown Wasm import would skip the scheduler's cleanup. Keep the
  // original fault, including its source location, until Rust returns.
  readonly #tick = (index: number, dt: number, release: number, behind: number) => {
    try {
      if (index < 0) this.target.tick(dt)
      else this.target.tickTask(index, dt, releases[release])
      if (behind < 0) return this.target.taskRan?.(index) === false ? 0 : 1
      this.onScan?.(behind)
      return 1
    } catch (error) {
      this.#exception = error
      return -1
    }
  }

  #idle() {
    if (this.#running) throw Error('PLC scheduler is already running')
    return this.#clock
  }

  advance(realDtSec: number): ScanResult {
    const clock = this.#idle()
    const tasks = this.target.tasks
    if (tasks !== this.#tasks) {
      if (tasks.length || this.#tasks?.length) clock.configure(taskRows(tasks))
      this.#tasks = tasks
    }
    this.#running = true
    try {
      const count = clock.advance(realDtSec, this.#tick)
      if (Number.isNaN(count)) throw this.#exception
      return { scans: count < 0 ? -count - 1 : count, overrun: count < 0 }
    } finally {
      this.#running = false
      this.#exception = undefined
    }
  }

  reset(): void { this.#idle().reset() }

  get periodSec(): number { return this.#period }
  set periodSec(sec: number) {
    this.#idle().setPeriod(sec)
    this.#period = sec
  }

  get scansRun(): number { return this.#idle().scansRun() }
  get overruns(): number { return this.#idle().overruns() }
}

/**
 * Drives a plain {@link Scannable} - one program, one period - which is all a program with no
 * tasks needs. The same scheduler underneath, so the two can never disagree about a period.
 */
export class ScanEngine extends TaskScheduler {
  constructor(scannable: Scannable, opts: { periodSec?: number; maxCatchUp?: number } = {}) {
    super({ tasks: [], tick: (dt) => scannable.tick(dt), tickTask: () => undefined }, opts)
  }
}
