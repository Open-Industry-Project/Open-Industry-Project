// Each controller has its own program, memory and I/O (plc/controller.ts controllerRuns).
// Machine PLCs share the line's qualified tag namespace and exchange signals at step boundaries.
// A named controller with its own address space reads `Cell2::%IX0.0` as %IX0.0 and restores
// its prefix when writing. The parts read one table of all the outputs (sim/behaviorBus.ts).
//
// Every host interleaves its scans on the same step, so two controllers keep the lockstep one does (PlcHost). The
// variables of every host are one watch table, keyed as the organizer names them: an instance's variables by the
// instance (`LineB.Run`), which are unique across controllers. A force or a write goes to the host that runs the
// instance it names, and anything else to the default controller.

import type { SignalReader } from '../core/signalImage'
import { PROJECT_PLC, type MachinePlcAction } from '../core/machinePlc'
import { CONTROLLER_SEP, controllerOf, tagsForController } from '../core/io/controllerTag'
import { LocalPlcLink, StError, type TagValue, type WiredBindings } from '../plc'
import { moduleKey, type ProjectModule } from '../core/project/projectModule'
import { moduleProgram, type PlcModule } from '../plc/moduleProgram'
import { hostModule } from '../plc/moduleWire'
import { deviceProgram, type DeviceNames } from '../plc/deviceLink'
import { Dispatch, dispatchKernel } from '../plc/scanDispatch'
import type { WatchPlan } from '../plc/types'
import { HASH_SEED, hashBytes, hashState } from '../core/replayState'
import { MachineNetwork, VirtualPlc, type NetworkLink } from './machineNetwork'
import { PlcHost } from './plcHost'
import type { PlcFrameState, PlcFrameWire, PlcWorldPort, ScanTime } from './plcHost'
import { groupWatch, type FrameWatch } from './plcWatchPlan'
import { ScanTrace } from './scanTrace'

/** One controller's program as the worker is sent it. */
export interface PlcRun {
  /** the controller's name; null for the default one */
  controller: string | null
  /** A virtual machine controller uses the line's qualified instance tags without a controller prefix. */
  machinePlc?: string
  /** Name translation for a PLC with its own document. */
  device?: DeviceNames
  /** Standalone devices do not change a sole project instance's bare I/O. */
  projectAliases?: boolean
  /** Links crossing controller boundaries, carried once on the default run. */
  network?: readonly NetworkLink[]
  source: string
  /** a program compiled outside the app, run in place of `source` (plc/moduleProgram.ts) */
  module?: PlcModule | ProjectModule
  periodSec?: number
  wired?: WiredBindings
  /** the program instances it runs, which own the variables named `Instance.Name` */
  instances?: readonly string[]
}

/** Compiled controllers and their scan observer stay in the owning worker. */
interface LocalPrograms {
  links: readonly LocalPlcLink[]
  onScan?(index: number, behind: number): void
}

interface Member {
  controller: string | null
  host: PlcHost
  machine?: VirtualPlc
  networkOnly: boolean
  port: PlcWorldPort
  /** Last outputs of a controller outside the machine network, with its prefix where needed. */
  out: Record<string, number | boolean | string>
}

/** `tags` with `controller`'s name put on every key. */
function prefixed(tags: Readonly<Record<string, TagValue>>, controller: string): Record<string, TagValue> {
  const out: Record<string, TagValue> = {}
  for (const k in tags) out[controller + CONTROLLER_SEP + k] = tags[k]!
  return out
}

const moduleId = ({ module: m }: PlcRun) => m && ('data' in m ? moduleKey(m) : m.hash)

/** Whether two lists of runs are the same programs on the same controllers: what a controller built from one may be
 *  restarted for the other on (PlcGroup.restart). Their scan times and wiring may differ. */
export function samePrograms(a: readonly PlcRun[], b: readonly PlcRun[]): boolean {
  return a.length === b.length && a.every((r, i) => r.controller === b[i]!.controller && r.machinePlc === b[i]!.machinePlc &&
    r.projectAliases === b[i]!.projectAliases && JSON.stringify(r.device) === JSON.stringify(b[i]!.device) &&
    r.source === b[i]!.source && moduleId(r) === moduleId(b[i]!) && (r.instances ?? []).join(',') === (b[i]!.instances ?? []).join(','))
}

/** What a restart takes of each run, in the order the group was built from them. */
export type PlcRerun = Pick<PlcRun, 'periodSec' | 'wired' | 'network'>

export class PlcGroup {
  readonly #members: Member[]
  readonly #instances = new Map<string, Member>()
  readonly #devices = new Map<string, Member>()
  #network?: MachineNetwork
  readonly #dispatch?: (stepSec: number) => void
  #scannedFor = -1
  // The recording and a short live trace may be selecting different names.
  readonly #traces = new Map<boolean, { trace: ScanTrace; observers: ((behind: number) => void)[] }>()
  #boundary = 0

  /** Bind just the selected names. The owning controller wins on a name clash. */
  #select(names: readonly string[]) {
    const read = this.#members.map(m => {
      if (!m.controller || m.machine) return m.host.traceReader(names)
      const prefix = m.controller + CONTROLLER_SEP
      return m.host.traceReader(names.map(name => name.startsWith(prefix) ? name.slice(prefix.length) : name))
    })
    const initial = read.map(f => f())
    const owners = names.map((name, i) => {
      const owner = this.ownerIndex(name)
      return initial[owner]?.[i] !== undefined ? owner : initial.findIndex(row => row[i] !== undefined)
    })
    return { read, owners, values: owners.map((owner, i) => initial[owner]?.[i]) }
  }

  readTags(names: readonly string[]) { return this.#select(names).values }

  /** Each release sees only its own controller's new values. The other PLCs retain
   * their last values until they run, even if a command wrote to them between scans. */
  startTrace(names: string[], time: number, recording = false): boolean {
    if (this.#traces.has(recording) || !names.length || names.length > 64) return false
    try {
      const { read, owners, values } = this.#select(names)
      const trace = new ScanTrace(names, values, time, recording)
      const observers = this.#members.map((_, index) => {
        const slots = owners.flatMap((owner, i) => owner === index ? [i] : [])
        const sample = read[index]!
        return (behind: number) => {
          try {
            if (slots.length) {
              const row = sample()
              for (const i of slots) values[i] = row[i]
            }
            trace.scan(this.#boundary - behind, values)
          } catch {
            // An unavailable diagnostic must never fault the controller.
            this.#clearTrace(recording)
          }
        }
      })
      this.#traces.set(recording, { trace, observers })
      this.#bindTraces()
      return true
    } catch {
      this.#clearTrace(recording)
      return false
    }
  }

  #bindTraces() {
    this.#members.forEach(({ host }, i) => {
      const live = this.#traces.get(false)?.observers[i]
      const recording = this.#traces.get(true)?.observers[i]
      host.setScanObserver(live && recording ? behind => { live(behind); recording(behind) } : live ?? recording)
    })
  }

  #clearTrace(recording: boolean) {
    if (this.#traces.delete(recording)) this.#bindTraces()
  }

  stopTrace() {
    const trace = this.#traces.get(false)?.trace
    this.#clearTrace(false)
    return trace?.finish()
  }

  drainScans(stop = false) {
    const delta = this.#traces.get(true)?.trace.drain(this.#boundary)
    if (stop || delta?.changesOmitted) this.#clearTrace(true)
    return delta
  }

  /** Live commands can arrive after the threaded controller has already scanned for this step.
   * Finish those same scans here before applying a command. */
  beforeStep(world: PlcWorldPort, stepSec: number): void {
    if (this.#scannedFor === world.stepCount) {
      // A restored scan has no port until the branch first touches this boundary.
      if (this.#network) this.#world = world
      if (this.#dirty) this.#publish(world)
      return
    }
    this.interleave(world, stepSec)
    this.#scannedFor = world.stepCount
  }

  /** One local ST controller. A refused edit leaves its current program attached. */
  prepareChange(source: string, warm = false): (() => boolean) | null {
    if (this.#members.length !== 1 || !this.#main) return null
    try {
      return this.#main.host.prepareChange(source, warm)
    } catch {
      // A compile error in a candidate must not fault the running PLC.
      return null
    }
  }

  captureLocal() {
    if (!this.#members.length) return null
    const network = this.#network?.capture()
    const layout = this.#network?.layout
    const machines = this.#members.map(m => m.machine?.capture())
    const saved: { restore(host: PlcHost): void; controller: Member['controller']; out: Member['out'] }[] = []
    for (const { host, controller, out } of this.#members) {
      const restore = host.captureLocal()
      if (!restore) return null
      saved.push({ restore, controller, out: { ...out } })
    }
    const scanned = this.#scannedFor
    const dirty = this.#dirty
    return (fresh: PlcGroup) => {
      if (fresh.#network?.layout !== layout || fresh.#members.length !== saved.length ||
        saved.some((row, i) => fresh.#members[i]!.controller !== row.controller))
        throw Error('PLC checkpoint requires the same local controllers')
      saved.forEach(({ restore, out }, i) => {
        const member = fresh.#members[i]!
        restore(member.host)
        machines[i]?.(member.machine!)
        member.out = { ...out }
      })
      if (network) fresh.#network!.restore(network)
      fresh.#dirty = dirty
      fresh.#scannedFor = scanned
    }
  }

  stateHash(): number {
    let hash = HASH_SEED
    for (const { host } of this.#members) {
      const plan = host.watchPlan()
      if (!plan) throw new Error('Replay needs a typed PLC memory image')
      plan.refresh?.()
      hash = hashBytes(new Uint8Array(plan.memory), hash)
    }
    if (this.#network) {
      const controls = this.#members.map(m => m.machine?.status(m.host.perf.scans))
      hash = hashBytes(this.#network.capture(), hash)
      hash = hashState(controls, hash)
    }
    return hash
  }
  // the world of the step being interleaved, and its tag writes, read once for every host
  #world: PlcWorldPort | null = null
  #writes: Record<string, number | boolean | string> | null = null
  #dirty = false

  /** Compile and attach every controller's program. Throws as PlcHost does, the error naming its controller. A module
   *  among them is run, and may never return: only on a thread that can be ended (sim/worker.ts keeps to that). */
  constructor(runs: readonly PlcRun[], local?: LocalPrograms) {
    if (local && local.links.length !== runs.length) throw Error('Expected one link per controller')
    const onScan = local?.onScan
    const distributed = runs.some(r => r.machinePlc !== undefined)
    this.#members = runs.map((r, i) => {
      const name = r.machinePlc ?? (distributed && r.controller === null ? PROJECT_PLC : undefined)
      const build = (wired?: WiredBindings) => {
        const source = r.module ? moduleProgram(hostModule(r.module)) : r.device ? deviceProgram(r.source, r.device) : r.source
        return new LocalPlcLink(source, wired, name !== undefined && !r.projectAliases)
      }
      const host = faultsNamed(r.machinePlc ?? r.controller, () => new PlcHost(
        local?.links[i] ?? build(r.wired), r.periodSec, undefined, onScan ? behind => onScan(i, behind) : undefined,
        !local && !r.module && !r.device,
      ))
      // The first slot carries the line's links even without supervisor code. Keep
      // its index for replay and wiring, but never schedule an empty project task.
      const networkOnly = name === PROJECT_PLC && !r.source && !r.module
      const m: Member = { controller: r.controller, host, port: null!, out: {}, networkOnly }
      for (const instance of r.instances ?? []) this.#instances.set(instance.toUpperCase(), m)
      if (r.device) this.#devices.set(r.device.name.toUpperCase(), m)
      if (name !== undefined && !networkOnly) m.machine = new VirtualPlc(name, host, build, r.wired)
      m.port = this.#portFor(m)
      return m
    })
    if (distributed) this.#network = this.#bindNetwork(runs)
    if (distributed || this.#members.length !== 1 || this.#members[0]!.controller !== null) {
      this.#dispatch = this.#bindDispatch()
    }
  }

  #bindNetwork(runs: readonly PlcRerun[]) {
    const machines = this.#members.flatMap(m => m.machine ?? [])
    return new MachineNetwork(machines, runs.flatMap(r => r.network ?? []), name => this.#ownerOf(name).machine)
  }

  /**
   * Every controller as it was when attached, for another run of the same programs ({@link samePrograms}, which the
   * caller has checked): each program back as compiled and its host made again on that run's scan time and wiring
   * (PlcHost.restart). Nothing is compiled. False when a program cannot restart, and then nothing has changed.
   */
  restart(runs: readonly PlcRerun[]): boolean {
    if (runs.length !== this.#members.length || !this.#members.every((m) => m.host.restartable)) return false
    this.#clearTrace(false)
    this.#clearTrace(true)
    this.#boundary = 0
    this.#members.forEach((m, i) => {
      faultsNamed(m.controller, () => m.host.restart(runs[i]!.periodSec, runs[i]!.wired))
      m.out = {}
      if (m.machine) m.machine = m.machine.fresh(runs[i]!.wired)
    })
    if (this.#network) this.#network = this.#bindNetwork(runs)
    this.#scannedFor = -1
    this.#world = null
    this.#writes = null
    this.#dirty = false
    return true
  }

  /** The port a host reads and writes the world through: its own tags in, its outputs collected for the merge. */
  #portFor(m: Member): PlcWorldPort {
    const world = (): PlcWorldPort => this.#world!
    const writes = () => this.#writes ??= world().behaviorTagWrites()
    let previous: SignalReader | undefined
    let scoped: SignalReader | undefined
    return {
      behaviorSignals: () => {
        const source = world().behaviorSignals?.()
        if (m.machine) return m.machine.sample(source, writes)
        if (!source || m.controller === null) return source
        if (previous !== source) {
          const name = m.controller
          const prefix = name + CONTROLLER_SEP
          previous = source
          scoped = {
            get revision() { return source.revision },
            get slotKinds() { return source.slotKinds },
            get slotNumbers() { return source.slotNumbers },
            bind: names => source.bind(names.map(name => prefix + name)),
            read: i => source.read(i),
          }
          if (source.capture) scoped.capture = () => {
            const saved = source.capture!()
            return () => tagsForController(saved(), name)
          }
        }
        return scoped
      },
      behaviorTagWrites: () => {
        const all = writes()
        return m.controller === null ? all : tagsForController(all, m.controller)
      },
      setBehaviorInputTags: (tags) => {
        if (m.machine) {
          if (m.machine.output === tags) return
          m.machine.output = tags
        } else m.out = m.controller === null ? tags : prefixed(tags, m.controller)
        this.#dirty = true
      },
      get stepCount() {
        return world().stepCount
      },
    }
  }

  /** The default controller's host. Absent while a PLC outside the app runs the default controller and the group holds
   *  only the others (editor/controller/program.ts), so nothing may take the first member for it. */
  get #main(): Member | undefined {
    return this.#members.find((m) => m.controller === null)
  }

  /** The host that runs the instance `name` is in, or the default controller's, or (with no default here) the first. */
  #ownerOf(name: string): Member {
    const device = controllerOf(name)
    if (device) {
      const owner = this.#devices.get(device.toUpperCase())
      if (owner) return owner
    }
    const dot = name.indexOf('.')
    const owner = dot < 0 ? undefined : this.#instances.get(name.slice(0, dot).toUpperCase())
    return owner ?? this.#main ?? this.#members[0]!
  }

  /** Resolve a recorded intervention against the same program that will receive it. */
  ownerIndex(name: string): number {
    return this.#members.indexOf(this.#ownerOf(name))
  }

  actionKinds() {
    const read = this.#members.map(m => m.host.actionKinds())
    return (name: string) => read[this.ownerIndex(name)]?.(name)
  }

  hasMachine(name: string) { return this.#members.some(m => m.machine?.name === name) }

  machineStates() {
    if (!this.#network) return
    return this.#members.flatMap(m => m.machine ? [m.machine.status(m.host.perf.scans)] : [])
  }

  /** `values` split by the host each name goes to. */
  #split<V>(values: Readonly<Record<string, V>>): Map<Member, Record<string, V>> {
    const out = new Map<Member, Record<string, V>>(this.#members.map((m) => [m, {}]))
    for (const [k, v] of Object.entries(values)) out.get(this.#ownerOf(k))![k] = v
    return out
  }

  /** One step's scans on every controller (PlcHost.interleave), their outputs handed to the world as one table. */
  interleave(world: PlcWorldPort, stepSec: number): void {
    if (this.#traces.size) this.#boundary = world.stepCount * stepSec
    if (!this.#dispatch) return this.#members[0]!.host.interleave(world, stepSec)
    this.#world = world
    this.#writes = null
    this.#dispatch(stepSec)
  }

  #bindDispatch() {
    let seconds = 0
    let failure: unknown
    // Rust holds the member table during dispatch. Return faults as status
    // codes so the borrow ends before a local exception reaches the caller.
    const kernel = dispatchKernel((op, i) => {
      const m = this.#members[i]!
      try {
        switch (op) {
          case Dispatch.Network: this.#network!.advance(seconds); break
          case Dispatch.Running: return Number(m.machine!.state === 'running')
          case Dispatch.Controller:
            faultsNamed(m.machine ? null : m.controller, () => m.host.interleave(m.port, seconds))
            return Number(this.#dirty)
          case Dispatch.Fault: {
            const e = failure as StError
            m.machine!.fail(`${e.message} (line ${e.pos.line}, column ${e.pos.col})`)
            this.#dirty = true
            break
          }
          case Dispatch.Publish: this.#publish(this.#world!); break
          default: throw Error('Unexpected PLC group operation')
        }
        return 0
      } catch (error) {
        failure = error
        return op === Dispatch.Controller && error instanceof StError ? 2 : 3
      }
    })
    const group = kernel.group(Uint8Array.from(this.#members, m => m.networkOnly ? 2 : m.machine ? 1 : 0))
    return (stepSec: number) => {
      seconds = stepSec
      const ok = group(!!this.#network, this.#world!.stepCount === 0, this.#dirty)
      const error = failure
      failure = undefined
      if (!ok) throw error
    }
  }

  #publish(world: PlcWorldPort) {
    this.#dirty = false
    const merged: Record<string, number | boolean | string> = {}
    for (const m of this.#members) Object.assign(merged, m.machine?.output ?? m.out)
    world.setBehaviorInputTags(merged)
  }

  controlMachinePlc(name: string, action: MachinePlcAction): void {
    const machine = this.#members.find(m => m.machine?.name === name)?.machine
    if (!machine) return
    machine.control(action)
    // The command may follow the scans already made at this boundary. A stopped
    // belt must not receive that scan's last command for one more physics step.
    if (action === 'stop' || action === 'restart') {
      if (this.#world) this.#publish(this.#world)
      else this.#dirty = true
    }
  }

  get perf(): PlcHost['perf'] {
    const sum = { inputsMs: 0, scanMs: 0, imageMs: 0, scans: 0 }
    for (const m of this.#members) for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += m.host.perf[k]
    return sum
  }

  force(name: string, value: TagValue): void {
    this.#ownerOf(name).host.force(name, value)
  }

  setForces(forces: Readonly<Record<string, TagValue>>): void {
    const first = this.#members[0]!
    if (this.#members.length === 1 && !first.machine) return first.host.setForces(forces)
    const pending = Array.from(this.#split(forces), ([m, own]) => ({ m, own, apply: m.host.prepareForces(own) }))
    for (const { m, own, apply } of pending) {
      apply()
      if (m.machine) m.machine.forces = own
    }
  }

  write(values: Readonly<Record<string, TagValue>>): void {
    if (this.#members.length === 1) return this.#members[0]!.host.write(values)
    const pending: (() => void)[] = []
    for (const [m, own] of this.#split(values)) if (Object.keys(own).length) pending.push(m.host.prepareWrite(own))
    for (const apply of pending) apply()
  }

  /** The scan-time field: the default controller's program with no tasks of its own scans on it. */
  setPeriod(periodSec: number): void {
    this.#main?.host.setPeriod(periodSec)
  }

  get hasProjectProgram(): boolean {
    const project = this.#main
    return !!project && !project.networkOnly
  }

  canSelectPorts(controller: string | null): boolean {
    const member = this.#members.find(m => m.controller === controller)
    return !!member && !member.networkOnly && !member.machine && member.host.canSelectPorts
  }

  /** Re-bind one controller's program to the scene's wiring (null: the default one). */
  rebind(wired: WiredBindings, controller: string | null = null): void {
    const member = this.#members.find((m) => m.controller === controller)
    member?.host.rebind(wired)
    member?.machine?.rebind(wired)
  }

  resetScanTimes(): void {
    for (const m of this.#members) m.host.resetScanTimes()
  }

  /** Every controller's tasks, another controller's named `Cell2::Task`. */
  scanTimes(): ScanTime[] {
    return this.#members.flatMap((m) => m.networkOnly ? [] : m.host.scanTimes().map((t) => (m.controller === null ? t : { ...t, task: (m.machine?.name ?? m.controller) + CONTROLLER_SEP + (t.task || 'Main') })))
  }

  /** The shared PLC thread reads a single default controller's arena. */
  watchPlan(): WatchPlan | null {
    const main = this.#main
    return main && this.#members.length === 1 ? main.host.watchPlan() : null
  }

  #watch?: ReturnType<typeof groupWatch>
  #currentWatch() {
    if (this.#watch === undefined) this.#watch = groupWatch(this.#members)
    return this.#watch
  }

  /** A watch frame can join multiple controller arenas, including unlisted arrays. */
  frameWatch(): FrameWatch | null {
    return this.#currentWatch()?.frame ?? null
  }

  /** Borrow a live view for local breakpoint checks between scans. */
  watchValues() {
    return this.#currentWatch()?.values() ?? this.snapshot().watch
  }

  get watchAliases() { return this.#main?.host.watchAliases }

  /** One frame's PLC state for every controller: one watch table, and the process images with each name put on. */
  snapshot(opts: { watch: false }): PlcFrameWire
  snapshot(opts?: { watch?: true }): PlcFrameState
  snapshot(opts?: { watch?: boolean }): PlcFrameWire {
    const main = this.#main
    const shot = (h: PlcHost): PlcFrameWire => (opts?.watch === false ? h.snapshot({ watch: false }) : h.snapshot())
    if (main && this.#members.length === 1) return shot(main.host)
    const shots = this.#members.filter(m => !m.networkOnly).map((m) => ({ m, s: shot(m.host) }))
    // the default controller's images go on as they are, another's with its name put on
    const named = (m: Member, tags: Readonly<Record<string, TagValue>>): Record<string, TagValue> => (m.controller === null || m.machine ? { ...tags } : prefixed(tags, m.controller))
    const others = shots.filter(({ m }) => m !== main)
    const own = shots.find(({ m }) => m === main)?.s
    // The default input image includes every part. Only the controller
    // that owns a name can say when it last sampled that part.
    const inputs: Record<string, TagValue> = {}
    if (own) {
      const scoped = new Set(others.map(({ m }) => m.controller))
      for (const key in own.inputs) if (!scoped.has(controllerOf(key))) inputs[key] = own.inputs[key]!
    }
    for (const { m, s } of others) Object.assign(inputs, named(m, s.inputs))
    return {
      ...(this.#network && { machinePlcs: this.machineStates() }),
      // the default controller's own names win over another's copy of the same top-level variable
      ...(shots[0]!.s.watch ? { watch: Object.assign({}, ...others.map(({ s }) => s.watch), own?.watch ?? {}) as PlcFrameState['watch'] } : {}),
      inputs,
      outputs: Object.assign({}, ...shots.map(({ m, s }) => m.machine?.output ?? named(m, s.outputs))),
      // the scans the frame counts are the default controller's, or the first one's when a PLC outside runs the default
      scansRun: (own ?? shots[0]!.s).scansRun,
      overruns: shots.reduce((n, { s }) => n + s.overruns, 0),
      scanTimes: this.scanTimes(),
    }
  }
}

/** Run `fn`, putting the controller's name before the message of anything it throws, so a fault says whose it was. */
function faultsNamed<T>(controller: string | null, fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    // defineProperty, not assignment: under lockdown Error.prototype is frozen, and assigning a property it has throws
    if (controller !== null && e instanceof Error) {
      try {
        Object.defineProperty(e, 'message', { value: `${controller}: ${e.message}` })
      } catch {
        // a frozen error keeps its own message: the fault still stops the run, unnamed
      }
    }
    throw e
  }
}
