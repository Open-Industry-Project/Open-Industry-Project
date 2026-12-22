/// <reference lib="webworker" />

// First: part behaviors step in this worker, so it locks down before anything else runs (core/lockdownBoot.ts)
import '../core/lockdownBoot'
import { prepareCoreWasm } from '../core/wasmStore'
import type { BreakpointHit, FlowBreakpoints } from '../core/flow/flowFacts'
import { ConditionMonitor } from '../core/flow/conditions'
import { memoryTable } from '../core/watchTable'
import { subscribePartDiagnostics } from '../core/parts/partDiagnostics'
import { clearPackages, listPackages } from '../core/parts/partRegistry'
import { NO_SANDBOX, partSandboxActive } from '../core/parts/partSandbox'
import { setPartCallBeacon } from '../core/parts/partScript'
import { prepareMessageScripts } from './scriptCompiler'
import { SimulationEngine } from './engine'
import { StError } from '../plc'
import { installCompiler } from '../plc/rustCompiler'
import { wasmCompiler } from '../plc/rustCompilerWasm'
import { Command, type StepHost } from './runHost'
import initContacts from './contactModule'
import { WATCH_HZ } from './plcHost'
import { PlcGroup, samePrograms, type PlcRun } from './plcGroup'
import type { PlcFrameSent, PlcFrameWire } from './plcHost'
import { PlcThread, PlcThreadFault, plcThreadWanted, startPlcThread, type PlcThreadWorker } from './plcThread'
import type { FrameWatch } from './plcWatchPlan'
import type { MainToWorker, NativeResume, SimulationRuntime, WorkerToMain } from './protocol'
import { resumeInputs } from './nativeResume'
import { workerRefresh } from './workerRefresh'
import { CargoWireEncoder } from './cargoWire'
import { changesRigLayout, FrameWireEncoder, RecordEncoder } from './frameWire'
import { PoseCursor } from '../core/cargoChanges'
import { directInput, hasMachinePlc, interventionNote } from './runInputs'
import type { Intervention } from '../core/flow/interventions'
import { runStimuli } from './runStimuli'
import { faultText } from './faultText'
import { inputPage, type RunLog } from './runLog'
import type { SimWorld } from './world'
import { ContactLoader } from './contactLoader'

installCompiler(wasmCompiler())

let runtime: SimulationRuntime
let restoring = false

// the page's loop-tick counter ('beacon'); null where memory cannot be shared, and a paused loop sends 'alive' instead
let progress: Int32Array | null = null
// how often a paused loop without the counter sends 'alive': well inside the page watchdog's SIM_HANG_MS
const ALIVE_MS = 1000

let engine: SimulationEngine | null = null
// interventions not yet shipped (core/flow/interventions.ts), and whether this run's capture cutoff has been sent
let interventions: Intervention[] = []
let cutSent = false
let retainedRun: RunLog | null = null
/** the runs `plc` was built from, and whether it came from the run before (StepStats.plcKept) */
let plcRuns: readonly PlcRun[] | null = null
let plcKept = false
// The controller of the last run, kept when that run ended without a fault. A run of the same programs restarts it
// (PlcGroup.restart): the programs are not compiled again, and they scan on the code the last run left optimised,
// where a new controller's first seconds are several times slower. One is kept, and any other run ends it.
let parked: { runs: readonly PlcRun[]; plc: PlcGroup | PlcThread } | null = null
function endParked(): void {
  if (parked?.plc instanceof PlcThread) parked.plc.stop()
  parked = null
}
/** Detach the program. `keep`: its run ended as asked, so its controller is kept for the next run. Otherwise a
 *  controller on its own worker is ended with it. */
function dropPlc(keep = false): void {
  finishTrace?.(true)
  const plc = engine?.releaseController()
  conditions.resetEdges()
  // (a module still in a scan may never leave it, so it is not kept)
  const settled = !(plc instanceof PlcThread && plcRuns?.some((r) => r.module)) || (keep && plc.settle())
  if (plc && keep && plcRuns && settled) {
    endParked()
    parked = { runs: plcRuns, plc }
  } else if (plc instanceof PlcThread) plc.stop()
  plcRuns = null
  plcKept = false
}
/** The kept controller restarted for `runs`, or null (it is then ended): none kept, other programs, or one that
 *  cannot restart. */
function takeParked(runs: readonly PlcRun[]): PlcGroup | PlcThread | null {
  const kept = parked
  if (!kept) return null
  parked = null
  let ok = false
  try {
    ok = samePrograms(kept.runs, runs) && kept.plc.restart(runs)
  } catch {
    // a controller that fails to restart is not used: the programs are compiled as on a first run
  }
  if (ok) return kept.plc
  if (kept.plc instanceof PlcThread) kept.plc.stop()
  return null
}
let schedule: ReturnType<StepHost['schedule']> | undefined
let wake: { stop(): void } | undefined
let paused = false
const conditions = new ConditionMonitor()
const loggedHits: { hit: BreakpointHit; time: number }[] = []
function logHit(hit: BreakpointHit): void {
  if (restoring) return
  const w = engine!.world
  loggedHits.push({ hit, time: w.stepCount / w.hz })
}

function configureBreakpoints(config?: FlowBreakpoints): void {
  conditions.configure(config?.conditions)
  if (config) engine?.world.setFlowBreakpoints(config, logHit)
}

function sampleBreakpoints(w: SimWorld): BreakpointHit | undefined {
  const plc = engine?.controller
  const t = w.stepCount / w.hz
  if (!conditions.needsWatch || !plc) return conditions.step(t, undefined, logHit)
  const watch = plc instanceof PlcThread ? memoryTable(plc.watchPlan().layout, plc.watchBytes()) : plc.watchValues()
  return conditions.step(t, watch, logHit)
}
// sim-clock multiplier (a time-scale factor): the loop accrues scaled time so the
// world runs more/fewer fixed steps (at its own rate) per real second. Persists across start/stop;
// the controller re-pushes the authoritative value on each start.
let timeScale = 1
// A wait for a module cannot split a tick around later messages. Stop and
// restart invalidate the pending publication but keep its recording ordered.
const coreWasmReady = prepareCoreWasm()
void coreWasmReady.catch(() => {})
let queue: Promise<void> = Promise.resolve()
let generation = 0
let rigLayout = 0
// cumulative physics step-cost counters for the current run (reset on each 'start'), shipped
// with every frame so perf probes can window-diff them
let stepMsTotal = 0
let stepMsMax = 0
let stepsDone = 0
// Frame assembly and part record encoding, timed separately from stepping.
let frameMsTotal = 0
let framesDone = 0
// interleaved PLC scan cost (plc.interleave): the third consumer of this thread's step budget,
// kept out of stepMsTotal so the bench's step numbers stay physics-only
let plcMsTotal = 0

// Messages that change what a frame shows without a step: a teleported body, cargo added or removed by a
// live edit, a promotion adopting a body. While paused, the loop publishes their result unstepped.
const HELD_EDITS = new Set<MainToWorker['type']>(['update', 'updatePatch', 'reloadPackage', 'adopt', 'moveBody', 'setGrabbedPose'])
self.onmessage = (e: MessageEvent<MainToWorker>) => {
  if (e.data.type === 'beacon') {
    // at once, not queued: it must be in place before any part code runs. A script is named by the package whose
    // behavior it is, looked up when the script is instantiated (once per placed part, never per step).
    progress = new Int32Array(e.data.progress)
    setPartCallBeacon(e.data.buffer, (source) => {
      const pkg = listPackages().find((p) => p.behavior === source)
      return pkg ? `${pkg.name} (${pkg.id})` : ''
    })
    return
  }
  if (e.data.type === 'start' || e.data.type === 'stop') generation++
  const owner = generation
  queue = queue.then(async () => {
    await coreWasmReady
    await handle(e.data, owner)
    if (paused && HELD_EDITS.has(e.data.type)) schedule?.command(Command.Dirty)
  }).catch((error: unknown) => {
    self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) } satisfies WorkerToMain)
  })
}

// Custom-part runtime diagnostics (a throwing step(), an unknown commanded joint, …) are raised in this
// worker's core/parts/partDiagnostics instance; mirror every event to the main thread so the editor's instance
// (the one the Inspector/console read) stays in sync. Already deduped + rate-limited at the source.
subscribePartDiagnostics((event) => post({ type: 'partDiagnostics', event }))

function post(msg: WorkerToMain, transfer: Transferable[] = []): void {
  self.postMessage(msg, transfer)
}

let finishTrace: ((stopped: boolean) => void) | undefined

/** Start and end at controller boundaries. The timer only closes the window.
 * All measurements happen on the controller that owns the scans. */
function traceTags({ seq, names, seconds }: Extract<MainToWorker, { type: 'traceTags' }>): void {
  const fail = (error: string) => post({ type: 'traced', seq, result: { error } })
  const plc = engine?.controller
  if (!engine || !plc) return fail('No running PLC program')
  if (finishTrace) return fail('A PLC trace is already running')
  if (!names.length || names.length > 64 || !Number.isFinite(seconds) || seconds <= 0 || seconds > 30)
    return fail('Choose 1 to 64 PLC variables and a trace duration of at most 30 seconds')
  const world = engine.world
  const time = () => world.stepCount / world.hz
  try {
    if (!plc.startTrace(names, time())) return fail('Cannot trace this selection. Try fewer variables or shorter names.')
  } catch (error) {
    return fail(String(error))
  }
  const finish = (stopped: boolean) => {
    if (finishTrace !== finish) return
    finishTrace = undefined
    clearTimeout(timer)
    try {
      const result = plc.stopTrace()
      if (!result) return fail('The PLC could not return the trace')
      post({ type: 'traced', seq, result: { ...result, to: time(),
        ...(stopped && { stopped: 'The program stopped or was replaced before the window ended' }) } })
    } catch (error) {
      fail(String(error))
    }
  }
  finishTrace = finish
  const timer = setTimeout(() => { queue = queue.then(() => finish(false)) }, seconds * 1000)
}

/** a PLC compile/runtime fault as a protocol message, with the ST source position when known */
// the variable table rides a frame WATCH_HZ times a second, not on every one (PlcHost.snapshot says why); a
// program just attached sends it at once, so nothing waits a tenth of a second for its first values
let watchSentAt = -Infinity
let watchSentFor: PlcGroup | PlcThread | null = null
// counts the programs whose table was sent. A program's keys never change, so the number names a key set.
let watchKeys = 0
let watchPlan: FrameWatch | null = null
function frameWatch(host: PlcGroup | PlcThread): FrameWatch | null {
  return host instanceof PlcThread ? { layout: host.watchPlan().layout, bytes: () => host.watchBytes() } : host.frameWatch()
}
/** The frame's PLC state. A copy of the program's memory it carries goes into `transfer`, to be handed over, not cloned. */
// The program's inputs and outputs are a value per tag, on every frame: 73 KB on an 800-part line, where a frame
// changes a few of them. They cross as far as they changed (frameWire.ts RecordEncoder), from whole for each program
// attached.
const plcIo = { inputs: new RecordEncoder(), outputs: new RecordEncoder() }
let plcIoSentFor: PlcGroup | PlcThread | null = null
function plcIoSent(host: PlcGroup | PlcThread, shot: PlcFrameWire): PlcFrameSent {
  if (plcIoSentFor !== host) {
    plcIoSentFor = host
    plcIo.inputs.reset()
    plcIo.outputs.reset()
  }
  const { inputs, outputs, ...rest } = shot
  const out: PlcFrameSent = rest
  for (const [field, record] of [['inputs', inputs], ['outputs', outputs]] as const) {
    const sent = plcIo[field].encode(record)
    if (sent === 'kept') (out.ioKept ??= []).push(field)
    else if (sent !== 'none' && 'patch' in sent) (out.ioPatches ??= {})[field] = sent.patch
    else if (sent !== 'none') out[field] = sent.whole
  }
  return out
}

function plcFrame(host: PlcGroup | PlcThread, force: boolean, transfer: Transferable[]): PlcFrameSent {
  return plcIoSent(host, plcFrameWhole(host, force, transfer))
}

function plcFrameWhole(host: PlcGroup | PlcThread, force: boolean, transfer: Transferable[]): PlcFrameWire {
  const now = performance.now()
  if (!force && watchSentFor === host && now - watchSentAt < 1000 / WATCH_HZ) return host.snapshot({ watch: false })
  const first = watchSentFor !== host
  if (first) {
    watchKeys++
    watchPlan = frameWatch(host)
  }
  watchSentAt = now
  watchSentFor = host
  if (watchPlan) {
    // the bytes, and the layout with the first of them: the main thread reads a value where it is (core/watchTable.ts)
    // (a controller on its own worker hands over a copy taken between two scans)
    const watchBytes = watchPlan.bytes()
    transfer.push(watchBytes)
    return { ...host.snapshot({ watch: false }), watchBytes, watchKeys, ...(first ? { watchLayout: watchPlan.layout } : {}) }
  }
  return { ...host.snapshot(), watchKeys }
}

function plcFaultMsg(err: unknown): WorkerToMain {
  // (a fault from the controller's own worker arrives as its message and place)
  if (err instanceof PlcThreadFault) return { type: 'plcFault', ...err.fault }
  return err instanceof StError
    ? { type: 'plcFault', message: err.message, line: err.pos.line, col: err.pos.col, offset: err.pos.offset }
    : { type: 'plcFault', message: String(err instanceof Error ? err.message : err) }
}

// ?physicsraw isolates the contact solver for benchmarks.
const benchRaw = self.name.includes('-raw')
// ?perfparts - opt into the O(parts) profiling timers (per-part script/rig cost + the beams/zones
// sub-phases). Off by default: a worker performance.now() is ~350 ns and these fire per part per step,
// so with them on ~1.4 us of every part's reported script cost is the measurement itself.
const perfParts = self.name.includes('-perfparts')
// ?plcthread - put the controller on a worker of its own whatever the program's size, or (?plcthread=0) never
// (plcThread.ts plcThreadWanted). Without it the controller goes there wherever it can.
const plcThreadMode = self.name.includes('-noplcthread') ? 'off' : self.name.includes('-plcthread') ? 'on' : 'auto'
const spawnPlcThread = (): PlcThreadWorker => new Worker(new URL('./plcThread.worker.ts', import.meta.url), { type: 'module', name: 'plc' }) as unknown as PlcThreadWorker

const contacts = new ContactLoader(async () => {
  const module = await initContacts()
  post({
    type: 'ready',
    physicsVariant: 'rust-wasm',
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    hardwareConcurrency: navigator.hardwareConcurrency ?? 0,
    conveyorListener: benchRaw ? 'none' : 'native',
  })
  return module
})

async function warm(signatures?: string[]): Promise<void> {
  if (signatures && !benchRaw && (await import('./beltProject')).mayCompile(signatures)) {
    await import('./factoryPhysics')
    return
  }
  await contacts.load()
}

async function handle(msg: MainToWorker, owner: number): Promise<void> {
  try {
    const preparation = prepareMessageScripts(msg)
    if (preparation) await preparation
    if (changesRigLayout(msg.type)) rigLayout++
    if (msg.type === 'forgetRun') {
      engine?.forgetRun()
      retainedRun = null
    } else if (msg.type === 'sendRun') {
      const log = engine?.readRun() ?? retainedRun
      if (msg.stimuli) msg.port.postMessage(log && runStimuli(log, msg.stimuli.duration))
      else msg.port.postMessage(msg.offset === undefined ? { log } : log && inputPage(log, msg.offset))
      msg.port.close()
    } else if (msg.type === 'recordWatch') {
      engine?.recordScans(msg.names, delta => post({ type: 'scanChanges', delta, epoch: msg.epoch }))
    } else if (msg.type === 'endCapture') {
      engine?.endCapture()
    } else if (msg.type === 'readRun') {
      post({ type: 'runLog', seq: msg.seq, log: engine?.readRun() ?? retainedRun })
    } else if (msg.type === 'warmup') {
      // Idle downloads never hold up Play or end a run on failure.
      void warm(msg.signatures).catch(err => console.warn('[sim] Warmup failed', err))
    } else if (msg.type === 'start') {
      retainedRun = null
      stopLoop()
      dropPlc(true)
      engine?.dispose()
      engine = null
      paused = false
      stepMsTotal = stepMsMax = stepsDone = frameMsTotal = framesDone = plcMsTotal = 0
      resetFrameWire()

      // This worker outlives its runs. A run knows only the packages its scene hands it (SimWorld registers them), so
      // a part whose package the scene lacks fails the same way on every run, not just when no earlier run had it.
      clearPackages()
      if (msg.sandboxed && !partSandboxActive()) throw new Error(NO_SANDBOX)
      rigLayout = msg.nativeLayoutId ?? rigLayout
      const resume = msg.nativeResume
      runtime = { kind: 'compatibility', reason: msg.compatibilityReason ?? (resume ? 'handoff' : 'scene') }
      if (resume?.frozen) retainedRun = { ...resume.frozen, scene: msg.scene, hz: msg.hz, physics: resume.guided ? 'industrial' : 'rust' }
      const physicsPlan = benchRaw || (resume && !resume.guided) ? undefined : (await import('./factoryPhysics')).factoryPlan({ scene: msg.scene })
      if (resume?.guided && !physicsPlan) throw Error('Unable to restore the guided layout')
      const source = physicsPlan ? contacts : await contacts.load()
      engine = new SimulationEngine(source, msg.scene, {
        physicsPlan, benchRaw, perfParts, hz: msg.hz,
        recordInputs: !!msg.recordInputs && !benchRaw && !resume?.frozen,
        onScan(ms) { plcMsTotal += ms },
        onPlcFault(error) {
          dropPlc()
          post(plcFaultMsg(error))
        },
      })
      // A handoff replays the original inputs. Rust already published that history.
      let forwardTags = !resume
      engine.world.recordTagChanges(true, changes => {
        if (forwardTags && owner === generation) post({ type: 'tagChanges', changes, rigLayout })
      })
      schedule = scheduleRun(engine, owner)
      schedule.command(Command.Scale, timeScale)
      interventions = []
      cutSent = false
      conditions.configure()
      loggedHits.length = 0
      if (resume) {
        await restoreNativeRun(engine, schedule, resume)
        forwardTags = true
      } else configureBreakpoints(msg.breakpoints)
      // ...but don't step it yet when the caller says it has more to send. Ownership ('setDrivenTags') and
      // the program ('runProgram') are separate messages, and a behavior that ticks before they arrive reads
      // an unfurnished world (see 'beginStepping' in protocol.ts for what goes wrong).
      if (!msg.deferStepping && owner === generation) startLoop()
    } else if (msg.type === 'beginStepping') {
      // idempotent, and a no-op once the world is gone: a stop between 'start' and here must take precedence
      if (engine && !wake && owner === generation) startLoop()
    } else if (directInput(msg)) {
      if (engine) {
        if (msg.type === 'controlMachinePlc') {
          // A command sent during reattachment may name a PLC that is no longer running here.
          if (!plcRuns || !hasMachinePlc(plcRuns, msg.name)) return
          // A paused restart has no later frame to replace the old watch values.
          watchSentAt = -Infinity
        }
        const { world } = engine
        const pending = world.prepareInput(msg)
        if (pending) await pending
        engine.input(msg)
        const note = interventionNote(msg, world.stepCount / world.hz)
        if (note) {
          interventions.push(note)
          // a paused run posts it on its next tick, so the mark shows before the next step
          if (paused) schedule?.command(Command.Dirty)
        }
      }
    } else if (msg.type === 'flowBreakpoints') {
      configureBreakpoints(msg.config)
    } else if (msg.type === 'setPaused') {
      // hold the world but stop stepping; the loop keeps running so resume is instant
      paused = msg.paused
      schedule?.command(Command.Pause, Number(paused))
    } else if (msg.type === 'step') {
      if (schedule) schedule.command(Command.Step, msg.steps ?? 1, msg.until, msg.seq)
      else if (msg.seq !== undefined) post({ type: 'stepped', seq: msg.seq, steps: 0, simTime: 0, interrupted: true })
    } else if (msg.type === 'rewind') {
      // Part scripts keep private state that cannot be copied.
      post({ type: 'rewound', seq: msg.seq, accepted: false, reason: 'This project cannot go back to an earlier step' })
    } else if (msg.type === 'inspectCargo') {
      if (engine) {
        const { world } = engine
        const { ids, velocities } = world.cargoVelocities()
        const touching = [...world.cargoContacts()]
        post({ type: 'cargoDetail', seq: msg.seq, simTime: world.stepCount / world.hz, ids, velocities, touching }, [ids.buffer, velocities.buffer])
      } else {
        post({ type: 'cargoDetail', seq: msg.seq, simTime: 0, ids: new Uint32Array(0), velocities: new Float32Array(0), touching: [] })
      }
    } else if (msg.type === 'setTimeScale') {
      // applied live by the running loop on its next tick
      timeScale = msg.scale
      schedule?.command(Command.Scale, timeScale)
    } else if (msg.type === 'traceTags') {
      traceTags(msg)
    } else if (msg.type === 'resetScanTimes') {
      engine?.controller?.resetScanTimes()
    } else if (msg.type === 'runProgram') {
      // attach (or live re-attach): compile here and scan in the step loop. The main thread already
      // compiled this source for validation, so a failure is a backstop - report it and stay detached.
      try {
        if (!engine) return
        // On a worker of its own when that gains something (plcThread.ts); the compile is awaited there, and the
        // messages behind this one wait with it. A program it cannot take (null) is compiled here.
        const kept = takeParked(msg.runs)
        const thread = kept ?? (plcThreadWanted(msg.runs, plcThreadMode) ? await startPlcThread(msg.runs, spawnPlcThread) : null)
        // A module may never return from a scan. On its own worker that ends one program, and here it would end the
        // simulation, so it does not fall back to this worker.
        if (!thread && msg.runs.some((r) => r.module)) throw new Error('a compiled program runs on a worker of its own, which this page could not start')
        const next = thread ?? new PlcGroup(msg.runs)
        dropPlc()
        engine.attach(msg, next)
        plcRuns = msg.runs
        plcKept = kept !== null
        // a kept controller is the same object as the last run's: its table and its I/O are sent whole again
        if (kept) {
          watchSentFor = null
          plcIoSentFor = null
        }
      } catch (err) {
        engine?.endCapture('fault', faultText(err))
        dropPlc()
        post(plcFaultMsg(err))
      }
    } else if (msg.type === 'applyProgram') {
      const accepted = engine?.applyProgram(msg.source, msg.warm) ?? false
      if (accepted && plcRuns) {
        plcRuns = plcRuns.map(run => ({ ...run, source: msg.source }))
        // The layout is unchanged but the local controller now reads another arena.
        if (watchSentFor && watchSentFor === engine?.controller) watchPlan = frameWatch(watchSentFor)
      }
      if (msg.seq !== undefined) post({ type: 'programApplied', seq: msg.seq, accepted })
    } else if (msg.type === 'stopProgram') {
      dropPlc(true)
      engine?.input(msg)
    } else {
      msg satisfies { type: 'stop' | 'beacon' }
      retainedRun = engine?.readRun() ?? retainedRun
      stopLoop()
      paused = false

      dropPlc(true)
      engine?.dispose()
      engine = null
      resetFrameWire()
    }
  } catch (err) {
    stopLoop()
    paused = false

    dropPlc()
    // free the physics world and its behaviors; a throw from the teardown must not hide the error that got us here
    try {
      engine?.dispose()
    } catch (disposeErr) {
      console.warn('[sim] dispose after a handler error threw', disposeErr)
    }
    engine = null
    resetFrameWire()
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}

/** Commands, signal delivery and delayed module loads share the worker's queue.
 * Rust decides how many steps to take and when a snapshot is visible. */
function startLoop(): void {
  const active = schedule!
  active.command(Command.Start)
  let aliveAt = 0
  const owner = generation
  let scheduled = false
  function signal() {
    if (owner !== generation || active !== schedule) return
    if (progress) Atomics.add(progress, 0, 1)
    else if ((paused || scheduled) && performance.now() - aliveAt >= ALIVE_MS) {
      aliveAt = performance.now()
      post({ type: 'alive' })
    }
    if (scheduled) return
    scheduled = true
    queue = queue.then(() => {
      if (owner === generation && active === schedule) return active.pump()
    }).catch(err => {
      stopLoop()
      post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
    }).finally(() => {
      scheduled = false
      if (owner === generation && active === schedule) arm()
    })
  }
  const { nextWake, refreshBackup } = active.clock
  let refresh = NaN, interval = NaN
  let expected = 0, backup = 0, coarseUntil = 0
  let timer: ReturnType<typeof setTimeout>
  // A coarse timer can be up to 16 ms late. While this persists, let a
  // matching display wake the worker first. Rust still counts elapsed time.
  const display = workerRefresh((end, elapsed) => {
    interval = elapsed
    refresh = end
    const now = performance.now()
    if (paused || now >= coarseUntil) return false
    const fallback = refreshBackup(end, interval)
    if (!(fallback > now)) return false
    backup = fallback
    if (!scheduled) {
      clearTimeout(timer)
      signal()
    }
    return true
  })
  // Two samples per second track drift without waking every frame.
  const sampleDisplay = () => {
    if (!paused) display.sample()
  }
  function alarm() {
    backup = 0
    const now = performance.now()
    if (!paused && now >= coarseUntil && now - expected > 4) {
      coarseUntil = now + 8000
      sampleDisplay()
    }
    signal()
  }
  function arm() {
    const now = performance.now()
    const deadline = backup > now && !paused
      ? Math.max(backup, nextWake(NaN, NaN))
      : nextWake(refresh, interval)
    // Round up to avoid an early timer and a second wait for the same step.
    const delay = Math.max(0, Math.ceil(deadline - now))
    expected = now + delay
    timer = setTimeout(alarm, delay)
  }
  arm()
  sampleDisplay()
  // A queued command or deferred module may outlast several steps. Keep the
  // watchdog alive without re-entering the unfinished pump.
  const pulse = setInterval(() => {
    if (scheduled) signal()
    sampleDisplay()
  }, ALIVE_MS)
  wake = { stop() {
    clearTimeout(timer)
    clearInterval(pulse)
    display.stop()
  } }
}

type StepHit = BreakpointHit | undefined

/** A live edit can require the SDK host. Replay through the scheduler so
 * its clock reaches the same step as the world before accepting edits. */
async function restoreNativeRun(run: SimulationEngine, active: NonNullable<typeof schedule>, resume: NativeResume) {
  const w = run.world
  let aliveAt = performance.now()
  async function advance(target: number) {
    if (w.stepCount === target) return
    if (target < w.stepCount || target > resume.end) throw Error('Unordered native run log')
    active.command(Command.Step, target - w.stepCount)
    while (w.stepCount < target) {
      await active.pump()
      if (performance.now() - aliveAt >= ALIVE_MS) {
        post({ type: 'alive' })
        aliveAt = performance.now()
      }
    }
  }
  restoring = paused = true
  try {
    active.command(Command.Start)
    active.command(Command.Pause, 1)
    let change = 0
    async function through(target: number) {
      while (change < resume.breakpointChanges.length) {
        const next = resume.breakpointChanges[change]!
        if (next.step > target) break
        await advance(next.step)
        configureBreakpoints(next.config)
        change++
      }
      await advance(target)
    }
    for (const { step, input } of resumeInputs(resume.inputs)) {
      await through(step)
      if (input.type === 'runProgram' && input.runs.some(r => r.module)) {
        // Rust ended every scan in time, but the scans after this run could still never return.
        const thread = await startPlcThread(input.runs, spawnPlcThread)
        if (!thread) throw Error('The controller module could not start on a worker of its own')
        dropPlc()
        run.attach(input, thread)
      } else {
        if (input.type === 'stopProgram') dropPlc()
        run.input(input)
      }
      if (input.type === 'runProgram') plcRuns = input.runs
    }
    await through(resume.end)
    if (w.stateHash() !== resume.finalWorld) throw Error('Native run diverged during transfer at step ' + resume.end)
    if ((run.controller?.stateHash() ?? null) !== resume.finalPlc) throw Error('Native PLC diverged during transfer at step ' + resume.end)
    w.drainTagChanges()
    w.drainFlowFacts()
    paused = resume.paused
    active.command(Command.Pause, Number(paused))
    if (paused) active.command(Command.Dirty)
  } finally {
    restoring = false
  }
}

function scheduleRun(run: SimulationEngine, owner: number) {
  const w = run.world
  let before = 0
  let start = 0
  let hit: StepHit
  let publishedHit: StepHit
  return run.host.schedule(w.hz, {
    start() {
      before = plcMsTotal
      start = performance.now()
      hit = undefined
    },
    // A paused step or a watched variable must see the current scan only.
    overlap: () => !paused && !conditions.needsWatch,
    breakpoint(step) {
      if (w.stepCount !== step) throw Error('World and runtime steps diverged')
      stepsDone = step
      if (restoring) {
        // Advance edge, hold and zone state without publishing old hits.
        sampleBreakpoints(w)
        w.takeFlowBreakpoint()
        return false
      }
      hit = finishStep(w, start, before)
      if (hit) paused = true
      return !!hit
    },
    hasController: () => run.controller !== null,
    publish(held, fullWatch) {
      if (!restoring && owner === generation) postFrame(w, held, fullWatch, hit)
      publishedHit = hit
      hit = undefined
    },
    reply(seq, steps, interrupted, stopped) {
      if (owner !== generation) return
      post({ type: 'stepped', seq, simTime: w.stepCount / w.hz, steps,
        ...(stopped && publishedHit ? { breakpoint: publishedHit } : {}), ...(interrupted ? { interrupted: true as const } : {}) })
    },
  })
}

function finishStep(w: SimWorld, start: number, before: number): StepHit {
  const dt = performance.now() - start - (plcMsTotal - before)
  stepMsTotal += dt
  if (dt > stepMsMax) stepMsMax = dt
  const change = sampleBreakpoints(w)
  const physical = w.takeFlowBreakpoint()
  return change?.kind === 'condition' ? change : physical ?? change
}

// partIds + dressings go out only when they changed (frameWire.ts); reset whenever the world is rebuilt or
// dropped, so a new world's first frame carries both in full
const frameWire = new FrameWireEncoder()
const cargoWire = new CargoWireEncoder()
const publishedPoses = new PoseCursor()
const sharedFrames = globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined'
function resetFrameWire(): void {
  frameWire.reset()
  cargoWire.reset()
  plcIoSentFor = null
}

/**
 * snapshot the world and ship it to the main thread. `held` = published while paused (a held edit or a Step);
 * `fullWatch` = carry the variable table even inside its 1/WATCH_HZ window, so a Step or a pause shows the values the
 * program has.
 */
function postFrame(w: SimWorld, held: boolean, fullWatch = false, breakpoint?: BreakpointHit): void {
  const plc = engine?.controller
  const plcTransfer: Transferable[] = []
  const tf = performance.now()
  const { frame: f, records } = w.publicationFrame(sharedFrames, frameWire)
  if (!sharedFrames) {
    plcTransfer.push(f.ids.buffer as ArrayBuffer)
    if (records.rigs) plcTransfer.push(records.rigs.poses.buffer as ArrayBuffer)
  }
  // The parcel views occupy one transferable block, even for a shared pose frame.
  if (f.deformations?.length) plcTransfer.push(f.deformations[0]!.positions.buffer as ArrayBuffer)
  const poseRows = publishedPoses.read(f)
  const flowFacts = w.drainFlowFacts()
  const tagChanges = w.drainTagChanges()
  engine?.drainScans()
  const notes = interventions.splice(0)
  // once, when input capture stops: replay is exact only up to there
  const cut = !cutSent ? engine?.cutoff : undefined
  if (cut) cutSent = true
  frameMsTotal += performance.now() - tf
  framesDone++
  post(
    {
      type: 'frame',
      count: f.count,
      simTime: f.simTime,
      ...cargoWire.encode(f, sharedFrames),
      poseRows,
      rigLayout,
      ...(f.deformations ? { deformations: f.deformations } : {}),
      ...frameWire.encode(f.partIds, f.dressings, f.shapes, f.shapeRefs, f.loads),
      ...records,
      ...(held ? { paused: true as const } : {}),
      ...(plc ? { plc: plcFrame(plc, fullWatch, plcTransfer) } : {}),
      ...(loggedHits.length ? { loggedHits: loggedHits.splice(0) } : {}),
      ...(breakpoint ? { breakpoint } : {}),
      flowOverflow: w.flowFactsOf().overflow,
      ...(flowFacts.length > 0 ? { flowFacts } : {}),
      ...(tagChanges.length > 0 ? { tagChanges } : {}),
      ...(notes.length > 0 ? { interventions: notes } : {}),
      ...(cut ? { replayCut: { reason: cut.reason, t: cut.step / w.hz, ...(cut.message && { message: cut.message }) } } : {}),
      stepStats: { runtime, totalMs: stepMsTotal, steps: stepsDone, maxMs: stepMsMax, frameTotalMs: frameMsTotal, frames: framesDone, plcTotalMs: plcMsTotal, ...(plc ? { plcSplit: { ...plc.perf } } : {}), ...(plc instanceof PlcThread ? { plcThread: true as const } : {}), ...(plc && plcKept ? { plcKept: true as const } : {}), worstStep: { ...w.worstStep }, overBudgetSteps: w.overBudgetSteps, ...(w.physicsErrors.steps > 0 ? { physicsErrors: { ...w.physicsErrors } } : {}), ...(w.perfParts ? { worstScriptCall: { ...w.worstScriptCall } } : {}), phases: { ...w.phaseMs, ...w.scriptPerf() }, scriptMsByPart: Object.fromEntries(w.scriptMsByPart), rigMsByPart: Object.fromEntries(w.rigMsByPart), ...w.bodyStats() },
    },
    plcTransfer,
  )
}

function stopLoop(): void {
  wake?.stop()
  wake = undefined
  schedule = undefined
}

export {}
