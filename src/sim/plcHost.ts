import type { SignalReader } from '../core/signalImage'
// Worker-side PLC host: owns the compiled ST program while a scene runs and interleaves its
// fixed-period scans between the physics steps, entirely inside the sim worker. Each step the
// loop calls interleave() before world.step(): the scan reads the tags behaviors wrote on the
// previous step (%I), runs however many whole scan periods one step of sim time covers, and
// applies its outputs (%Q) so the very next step's behaviors read them. That is the same
// lockstep the headless project-test runner uses (editor/project/projectTestRunner.ts), so the live sim
// and the test harness share one interleave semantics.
//
// The scan accumulator is driven from the fixed step dt (sim time), not wall clock. So the scan/step
// interleave is exactly reproducible, immune to render frame rate, main-thread jank, and tab throttling,
// and a timeScale change scales PLC time with physics automatically (more steps per real second →
// proportionally more scans). A main-thread driver would sample inputs at whatever cadence rAF managed;
// this samples at the sim's own rate, the true information rate of the world. See src/plc/DEVICE-IO.md.

import { LocalPlcLink, NO_WIRED_BINDINGS, SimController } from '../plc'
import { valueKinds, watchAliasesOf } from '../plc/link/plcLink'
import { resolveWatchKey } from '../core/watchKeys'
import { TaskScheduler } from '../plc/scanEngine'
import { MAX_SCANS_PER_STEP } from '../plc/scanSettings'
import type { RecordPatch } from './frameDecode'
import type { Schedulable, TaskInfo, WiredBindings } from '../plc'
import type { TagValue } from '../plc'
import type { WatchLayout } from '../core/watchTable'
import type { CompiledProgram, WatchPlan } from '../plc/types'

/** The slice of SimWorld the host needs - narrow so tests can drive it with a stub. */
export interface PlcWorldPort {
  /** part→PLC: the tags behaviors wrote on the last step, flattened across parts (last wins) */
  behaviorTagWrites(): Record<string, number | boolean | string>
  /** the same writes one at a time and in the same order, where the world can give them without building the table */
  eachBehaviorTagWrite?(put: (name: string, value: number | boolean | string) => void): void
  /** Unchanged while all input writers and their values are unchanged. */
  readonly behaviorTagRevision?: number
  behaviorSignals?(): SignalReader | undefined
  /** PLC→part: hold the scan's output tags for behaviors to read on their next step */
  setBehaviorInputTags(tags: Record<string, number | boolean | string>): void
  /** physics steps taken so far: 0 means no part has published a tag yet (see {@link PlcHost.interleave}) */
  readonly stepCount: number
}

/** Operating state is separate from the downloaded program and from the cable. */
export interface MachinePlcStatus {
  name: string
  state: 'running' | 'stopped' | 'faulted'
  connected: boolean
  scans: number
  fault?: string
}

/** PLC state shipped with each worker frame, for the watch table / IO monitor / scan HUD. */
export interface PlcFrameState {
  machinePlcs?: MachinePlcStatus[]
  /** every program variable (program-local names), for the watch table */
  watch: Readonly<Record<string, TagValue>>
  /** %I latched before the most recent scan */
  inputs: Readonly<Record<string, TagValue>>
  /** %Q the most recent scan resolved */
  outputs: Readonly<Record<string, TagValue>>
  scansRun: number
  overruns: number
  /** how long each task's scans take to execute, for the Watch dock's scan-time line */
  scanTimes: ScanTime[]
}

/**
 * One task's measured execution time: the real time its scans took on this machine, in ms. Its interval is sim time
 * and holds whatever this is (the scan interleaves with the physics steps), so a long scan slows the whole sim
 * rather than making the task late. It is the number to read when a program feels heavy.
 * The browser's clock has a 5 µs grain in a cross-origin isolated page, so a short scan's `lastMs` reads 0 or
 * 0.005; the average over many scans is finer than that.
 */
export interface ScanTime {
  /** the task's name; '' for a program with no tasks, which scans on the scan-time field */
  task: string
  kind: TaskInfo['kind']
  /** the task's interval in seconds; a step task runs once per physics step instead */
  periodSec: number
  /** scans timed since the program started, or since the last reset */
  scans: number
  lastMs: number
  avgMs: number
  maxMs: number
}

/** Running totals for one task's scans. */
interface ScanTally {
  scans: number
  totalMs: number
  lastMs: number
  maxMs: number
}
const emptyTally = (): ScanTally => ({ scans: 0, totalMs: 0, lastMs: 0, maxMs: 0 })

export { MAX_SCANS_PER_STEP, shortestHeldIntervalSec } from '../plc/scanSettings'

/** How often the variable table rides a frame (see {@link PlcHost.snapshot}). Faster than anything reads it. */
export const WATCH_HZ = 10

/** {@link PlcFrameState} as a frame carries it: the variable table only on the frames that bring a new one. */
/** {@link PlcFrameWire} as a frame carries it: `inputs` and `outputs` only as far as they changed since the last
 *  frame (frameWire.ts RecordEncoder). One of the record, a patch on the last one, or its name in `ioKept`. */
export type PlcFrameSent = Omit<PlcFrameWire, 'inputs' | 'outputs'> & {
  inputs?: PlcFrameState['inputs']
  outputs?: PlcFrameState['outputs']
  ioKept?: ('inputs' | 'outputs')[]
  ioPatches?: Partial<Record<'inputs' | 'outputs', RecordPatch>>
}

export type PlcFrameWire = Omit<PlcFrameState, 'watch'> & {
  watch?: PlcFrameState['watch']
  /** in place of `watch`: a copy of the controller's memory, read through the layout its program sent (core/watchTable.ts) */
  watchBytes?: ArrayBuffer
  /** where the watch values are in `watchBytes`: sent once per program, with its first copy */
  watchLayout?: WatchLayout
  /** which attached program the table is of: the same number means the same keys (core/watchKeys.ts) */
  watchKeys?: number
}

/** Reference programs have no addressable arena. Take their watch table once per scan. */
function tableReader(link: LocalPlcLink, names: readonly string[]) {
  const table = link.watch
  const aliases = watchAliasesOf(link.aliases)
  const keys = names.map(name => resolveWatchKey(table, name, aliases))
  return () => {
    const values = link.watch
    return keys.map(key => key === null ? undefined : values[key])
  }
}

export class PlcHost {
  // (the three are made again by a restart)
  #link!: LocalPlcLink
  #ctl!: SimController
  #engine!: TaskScheduler
  #trace?: (behind: number) => void
  // one tally per task, or one for a program with no tasks; indexed as the scheduler numbers them
  #tallies: ScanTally[] = []

  prepareChange(source: string, warm = false): (() => boolean) | null {
    const staged = !warm && this.#owned ? this.#link.prepareOwnedChange(source) : undefined
    const transfer = staged ?? this.#link.prepareChange(source, warm)
    if (!transfer) return null
    return () => {
      const link = transfer()
      if (!link) return false
      if (warm) {
        this.#reset(link, this.#engine.periodSec)
        return true
      }
      const timing = this.#engine.captureTiming()
      const images = this.#ctl.captureImages()
      this.#attach(link, this.#engine.periodSec)
      timing(this.#engine)
      images(this.#ctl)
      return true
    }
  }

  captureLocal() {
    const restore = this.#link.captureLocal()
    if (!restore) return null
    const timing = this.#engine.captureTiming()
    const images = this.#ctl.captureImages()
    const tallies = structuredClone(this.#tallies)
    const scans = this.perf.scans
    return (fresh: PlcHost) => {
      restore(fresh.#link)
      timing(fresh.#engine)
      images(fresh.#ctl)
      fresh.#tallies = structuredClone(tallies)
      fresh.perf.scans = scans
    }
  }

  readonly #owned: boolean
  /** Local project runs can supply a link already compiled and bound to the scene. */
  constructor(source: string | CompiledProgram | LocalPlcLink, periodSec?: number, wired?: WiredBindings,
    private readonly onScan?: (behind: number) => void, owned = typeof source === 'string') {
    this.#owned = owned
    this.#attach(source instanceof LocalPlcLink ? source : new LocalPlcLink(source, wired), periodSec)
  }

  /** Each machine controller latches only its own inputs. */
  get canSelectPorts(): boolean { return this.#link.canSelectPorts }
  get inputNames(): readonly string[] { return this.#link.inputs }
  get outputNames(): readonly string[] { return this.#link.outputs }
  actionKinds() { return valueKinds(this.#link) }

  offlineValue(name: string): TagValue {
    const type = this.#link.varInfo(name)?.type
    return type === 'BOOL' ? false : type === 'STRING' || type === 'WSTRING' || type === 'USTRING' ||
      type === 'CHAR' || type === 'WCHAR' || type === 'UCHAR' ? '' : 0
  }

  /** The controller and the scheduler around a link, as a new host has them. */
  #attach(link: LocalPlcLink, periodSec: number | undefined): void {
    this.#link = link
    const ctl = new SimController(link)
    this.#ctl = ctl
    // the scheduler drives the controller through this, so each scan is timed where it runs
    const timed: Schedulable = {
      get tasks() {
        return ctl.tasks
      },
      tick: (dt) => {
        const t0 = performance.now()
        const out = ctl.tick(dt)
        this.#record(0, performance.now() - t0)
        return out
      },
      tickTask: (index, dt, release) => {
        const t0 = performance.now()
        const out = ctl.tickTask(index, dt, release)
        if (ctl.taskRan(index)) {
          this.#record(index, performance.now() - t0)
          // The scheduler reports periodic deadlines. Event and step tasks run
          // at the boundary. A trigger can also run between two deadlines.
          if (this.#engine.onScan && ctl.tasks[index]!.kind !== 'periodic') this.#engine.onScan(0)
          else if (release === 'sample') this.#trace?.(0)
        }
        return out
      },
      taskRan: (index) => ctl.taskRan(index),
    }
    const onScan = this.#engine?.onScan ?? this.onScan
    this.#engine = new TaskScheduler(timed, { ...(periodSec !== undefined ? { periodSec } : {}), maxCatchUp: MAX_SCANS_PER_STEP, onScan })
  }

  setScanObserver(observer?: (behind: number) => void) {
    const project = this.onScan
    this.#trace = observer
    this.#engine.onScan = observer && project ? behind => { project(behind); observer(behind) } : observer ?? project
  }

  /** A compatible program edit can move the arena. Bind the selected names again on its first scan. */
  traceReader(names: readonly string[]) {
    let bound: LocalPlcLink
    let read: () => readonly (TagValue | undefined)[]
    return () => {
      if (bound !== this.#link) {
        bound = this.#link
        read = bound.tagReader(names, 'watch') ?? tableReader(bound, names)
      }
      return read()
    }
  }

  /** Whether the current controller can restart without recompilation. */
  get restartable(): boolean {
    return this.#link.restartable
  }
  /** Reset the program, link, scheduler and counters. If restart is unsupported,
   * return false and leave the running host unchanged. */
  restart(periodSec?: number, wired?: WiredBindings): boolean {
    const link = this.#link.restarted(wired ?? NO_WIRED_BINDINGS)
    if (!link) return false
    this.#reset(link, periodSec)
    return true
  }

  /** A cold restart in the same simulation keeps live wiring and timing settings.
   * Build a fresh link if the controller cannot restart in place. */
  restartMachine(build: (wired?: WiredBindings) => LocalPlcLink, wired?: WiredBindings): void {
    const link = this.#link.restarted(wired ?? NO_WIRED_BINDINGS) ?? build(wired)
    this.#reset(link, this.#engine.periodSec)
  }

  #reset(link: LocalPlcLink, periodSec: number | undefined): void {
    this.#attach(link, periodSec)
    this.#tallies = []
    const p = this.perf
    p.inputsMs = p.scanMs = p.imageMs = p.scans = 0
  }

  #record(index: number, ms: number): void {
    const t = (this.#tallies[index] ??= emptyTally())
    t.scans++
    t.totalMs += ms
    t.lastMs = ms
    if (ms > t.maxMs) t.maxMs = ms
  }

  /** Start the scan-time averages and maxima over (the Watch dock's Reset). The first scans include the engine
   *  warming up, so a maximum read after a reset is the steady one. */
  resetScanTimes(): void {
    this.#tallies = []
  }

  /** each task's {@link ScanTime}, in the controller's task order */
  scanTimes(): ScanTime[] {
    const tasks = this.#ctl.tasks
    const rows = tasks.length === 0 ? [{ task: '', kind: 'periodic' as const, periodSec: this.#engine.periodSec }] : tasks.map((t) => ({ task: t.name, kind: t.kind, periodSec: t.periodSec }))
    return rows.map((r, i) => {
      const t = this.#tallies[i] ?? emptyTally()
      return { ...r, scans: t.scans, lastMs: t.lastMs, avgMs: t.scans > 0 ? t.totalMs / t.scans : 0, maxMs: t.maxMs }
    })
  }

  /** Write one variable of the running program (a toggled bit); it shows in the next frame's watch. */
  force(name: string, value: TagValue): void {
    this.#link.force(name, value)
  }

  /** Hold variables at a value across scans until released (LocalPlcLink.setForces); the whole table each time. */
  setForces(forces: Readonly<Record<string, TagValue>>): void {
    this.#link.setForces(forces)
  }

  prepareForces(forces: Readonly<Record<string, TagValue>>): () => void {
    return this.#link.prepareForces(forces)
  }

  /** retune the cycle time live (the ST editor's scan-ms field); applies from the next step. A
   *  program with a CONFIGURATION ignores it: each of its tasks runs on its own interval. */
  setPeriod(periodSec: number): void {
    this.#engine.periodSec = periodSec
  }

  /** re-bind to the scene's wiring after an edit mid-run; the program keeps its variables, timers and scan phase */
  rebind(wired: WiredBindings): void {
    this.#link.bind(wired)
  }

  /** Write program variables by name before the next scan (an HMI's write, over the OPC UA server; LocalPlcLink.write). */
  write(values: Readonly<Record<string, TagValue>>): void {
    this.#link.write(values)
  }

  prepareWrite(values: Readonly<Record<string, TagValue>>): () => void {
    return this.#link.prepareWrite(values)
  }

  /**
   * One step's worth of control: latch %I from the world's last-step tag writes, drain the whole
   * scans `stepSec` of sim time covers (0..n - outputs hold between scans, like a real PLC), and
   * hand %Q back to the world for the step about to run. Call once per physics step, before
   * world.step().
   *
   * The first scan follows the parts' first step. Before a world has stepped, no part has published a tag, and a scan
   * then would read every input at its zero value: a normally-closed E-stop (TRUE = healthy) would read as struck on
   * scan 1 and latch the line on every Play. So on a world that has not stepped this does nothing (no scan, no PLC
   * time), and the parts take their first step on no PLC output, as at power-up. The first scan, before the second
   * step, sees what they published, by the same path as every scan after it. Our rule (IEC leaves when field inputs
   * are first valid to the implementation); a program attached to a world already running scans at once.
   *
   * May throw an StError / StFault - a runtime fault (a subscript out of range, a division by zero, a
   * loop the watchdog would have caught) - the caller detaches the program and reports, mirroring a faulted PLC
   * dropping out of Run.
   */
  interleave(world: PlcWorldPort, stepSec: number): void {
    if (world.stepCount === 0) return
    const t0 = performance.now()
    const signals = world.behaviorSignals?.()
    if (signals?.capture) this.#ctl.setSignalInputs(signals)
    else this.#ctl.setExternalInputs(world.behaviorTagWrites(), signals)
    const t1 = performance.now()
    const { scans } = this.#engine.advance(stepSec)
    const t2 = performance.now()
    const p = this.perf
    p.inputsMs += t1 - t0
    p.scanMs += t2 - t1
    p.scans += scans
    if (scans === 0) return
    // The output image the scan itself produced (%Q: every VAR_OUTPUT and every output bound by wiring, fresh per
    // scan): what a part is commanded by, and all a field device sees of a real PLC. Not the whole variable table,
    // for two reasons. The contract: a scene that read an internal variable here would work against this PLC and
    // break against a real one over the wire, and in project tests, which hand parts the outputs alone
    // (editor/project/projectTestRunner.ts). checkWiring calls such a read `undriven`, "stays at its zero value", and here
    // it does. A part that should see a variable is wired to it, which binds it as an output (plc/wiring.ts
    // wiredBindings). And the cost: the table lists every array element and UDT member a program holds (thousands
    // of values for a large one). Rebuilt after every scan, it measured five times the scan's own cost on a large
    // line, and 38% of the demo's IEC program's PLC time. The table is for the watch views, and is built when a
    // frame carries one (snapshot()).
    // LocalPlcLink retains the output table until a value changes.
    world.setBehaviorInputTags(this.#ctl.outputs)
    p.imageMs += performance.now() - t2
  }

  /** cumulative split of interleave()'s cost (ms): latching the parts' tag writes in, the scans themselves, and
   *  handing the resulting image back to the world. Shipped as StepStats.plcSplit; window-diff like the rest. */
  readonly perf = { inputsMs: 0, scanMs: 0, imageMs: 0, scans: 0 }

  /** A memory layout lets frames carry a copy of the controller bytes.
   * Controllers that supply only a watch table return null. */
  watchPlan(): WatchPlan | null {
    return this.#link.watchPlan()
  }

  get compactStorage(): boolean { return this.#link.compactStorage }

  get watchAliases() { return this.#link.aliases }

  /**
   * current PLC state for the frame payload (fresh objects - safe to structured-clone).
   *
   * `watch: false` leaves the variable table out ({@link PlcFrameWire}). It is by far the largest thing here (a real
   * program publishes five thousand values). Building it, cloning it across the thread boundary and collecting
   * it again on every frame would take a twelfth of the main thread's time for readers (the watch table, the rung
   * editor) that look eight times a second. The worker sends it at {@link WATCH_HZ}; the client keeps the last one.
   */
  snapshot(opts: { watch: false }): PlcFrameWire
  snapshot(opts?: { watch?: true }): PlcFrameState
  snapshot(opts?: { watch?: boolean }): PlcFrameWire {
    const { inputs, outputs } = this.#ctl.processImage
    return {
      ...(opts?.watch === false ? {} : { watch: this.#ctl.watch }),
      inputs,
      outputs,
      scansRun: this.#engine.scansRun,
      overruns: this.#engine.overruns,
      scanTimes: this.scanTimes(),
    }
  }
}
