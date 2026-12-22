// The attached ST program of the EditorController (../controller.ts): validate it, ship
// it to the sim worker, re-bind, stop, and the online writes. What is attached, its status and faults and the
// output-ownership mirror are this area's own state (ProgramState, held by the controller); the store, the sim
// and the link-side hooks come in as narrow dependencies (ProgramDeps).

import { controllerOf, controllerTag, partsForController } from '../../core/io/controllerTag'
import { defineMessages, t } from '../../core/i18n'
import {
  isWideDigits, lazyTable, markWatchKinds, memoryTable, overlayTable, WATCH_KIND,
  watchBit, watchBitWidth, watchGiven, watchHoldsBits, watchKind, watchReadOnly, wideValue,
} from '../../core/watchTable'
import type { SceneJSON } from '../../core/types'
import type { ControllerLink } from '../../core/controller'
import type { ControllerRun } from '../../plc/controller'
import type { WiredBindings } from '../../plc/link/plcLink'
import { bindMachines, distributed } from '../../plc/machineControllers'
import { machineParameterInputs } from '../../plc/machineParameters'
import type { PlcFault, SimClient } from '../../sim/client'
import { commsTags, ControllerError, controllerRuns, LocalPlcLink, runnableSource, StError, unhandledProgramTags } from '../../plc'
import type { TagValue } from '../../plc'
// deep import: the wiring check is a checker, not part of the runtime PLC surface the barrel exposes
import { checkWiring, wiredBindings } from '../../plc/wiring'
import { assertMachineAssembly } from '../../plc/machineInterfaces'
import { moduleDeclarations, moduleHolds, type PlcModule } from '../../plc/moduleManifest'
import { watchKindOf } from '../../core/watchTable'
import { plcModuleOf } from '../program/plcModule'
import { withWatchValue } from '../../core/watchKeys'
import { attachedProgram, programRefusal } from '../program/programReload'
import type { AttachedProgram } from '../program/programReload'
import type { PublishedProgram } from '../links/opcUaServer'
import type { EditorController } from '../controller'

const M = defineMessages('plcOperate', {
  integer: '{name} needs an integer from {lo} to {hi}.',
})

type Watch = Readonly<Record<string, TagValue>>

/** Snapshot of the attached ST program's bind/compile result, mirrored into the ST editor
 *  panel for display. `attached` is true while a program is driving the running sim. */
export interface ProgramStatus {
  attached: boolean
  unbound: string[]
  unwired: string[]
  warnings: string[]
  /** compile/attach error (formatted with line/col), else null */
  error: string | null
  /** the error is the controller table's, which has no line to point at: it is fixed in the organizer's tasks */
  errorInController?: boolean
}

/** What the controller faulted on, against the source it was running ({@link EditorController.plcFaults}). */
export interface PlcFaults {
  /** the program text the positions are in: a fault is drawn only while the editor still shows this */
  source: string
  /** the fault that stopped the program, if one did */
  fault: { message: string; line?: number; col?: number; offset?: number } | null
}

export const NO_PROGRAM: ProgramStatus = { attached: false, unbound: [], unwired: [], warnings: [], error: null }

/** The status line under an attach error when the program from before it is still running (attachProgram). */
const PREVIOUS_STILL_RUNNING = 'The program has an error, so the PLC is still running the previous one. Fix it, then Reload.'
/** The status line while an external PLC runs the default controller and the simulator runs other controllers: one
 *  owner (the attach) says it, so the default link's start and the attach cannot overwrite each other's line. */
export const DEFAULT_ON_PLC = 'An external PLC runs the default controller (Controller Properties), so its part of the program is not attached here.'

/** The attached ST program as the editor knows it: what is attached and running, its status and faults, and who it drives. */
export class ProgramState {
  // Whether an ST program is attached. The program itself runs in the sim worker (sim/plcHost.ts),
  // interleaving its scans between physics steps; the editor only validates the source, ships it
  // (SimClient.runProgram), and renders the worker's frame-borne PLC state (sim.plcState).
  plcAttached = false
  // What the last attach read from the document (program, table, a baked-in scan time), whether or not it compiled;
  // null when nothing is attached. Compared against the store: a program arriving after a slow room join gets adopted
  // (see adoptLateProgram), and any other difference is what the PLC dock's Reload offers (programOutOfDate).
  attached: AttachedProgram | null = null
  // The program text the worker is actually scanning, or null. Not always `attached.source`: an attach that fails
  // ships nothing, so the program from before it keeps running (see attachProgram).
  runningSource: string | null = null
  // The compiled program it runs in place of text, or null. Not `attached.module`, for the same reason.
  runningModule: PlcModule | null = null
  // the last attach failed to compile (or its controller table did), whatever still runs: see programAttachFailure
  attachFailed = false
  applying = false
  /** the attached program's last runtime fault, with the source it ran, until a program attaches again: the
   *  status line clears on Stop, and this is what the Problems dock keeps (see EditorController.plcFault) */
  fault: (PlcFault & { source: string }) | null = null
  attachedScanMs = 0
  // Each controller the simulator runs, kept so a scene edit mid-run can re-bind it (rebindProgram): its program as
  // declared, and the bindings last shipped. The default controller's has controller null; another one's binds to the
  // parts' tags that name it (core/io/controllerTag.ts partsForController).
  runs: { controller: string | null; declared: LocalPlcLink; wired: WiredBindings; machinePlc?: string }[] = []
  // the validation compile's initial variable image, shown by the watch getters until the first
  // worker frame carries live state (or indefinitely for a program attached while not running)
  seedWatch: Readonly<Record<string, TagValue>> | null = null
  // Output ownership, mirrored for the editor's own UI (the pilot "In auto" prompt): the tag keys the
  // attached program drives (its outputs, declared or bound by wiring): the same set shipped to the worker as
  // setDrivenTags. drivenRev bumps on attach, rebind and detach so per-frame consumers can memoize.
  // Three parts make it, each set by its own owner so none overwrites another: what the default controller drives (the
  // program here, or the external PLC run instead of it), what the named controllers the simulator runs drive, and
  // what the named controllers' links drive (`Cell2::...`, controller/plcLinks.ts).
  drivenKeys: ReadonlySet<string> = new Set()
  drivenRev = 0
  ownDriven: readonly string[] = []
  simDriven: readonly string[] = []
  linkDriven: readonly string[] = []
  // last attach result (bindings + compile error), surfaced to the ST editor panel
  status: ProgramStatus = NO_PROGRAM
  // panels that want to re-render when the program status changes (the ST editor)
  readonly watchers = new Set<() => void>()
  // what shows the held forces (the Watch dock, the toolbar's count): told when one is set or released
  readonly forceWatchers = new Set<() => void>()
  /** see EditorController.plcFaults */
  lastFault: PlcFaults['fault'] = null
  /** the program those are about: `runningSource` is cleared when the program stops, and they outlive it */
  faultSource = ''
  // the program the OPC UA server publishes while it runs (the attach's compile), so a server started mid-run can publish it
  uaProgram: PublishedProgram | null = null
  /** what was attached at each program change of this run (SimClient.programChanges), for a rewind to put back */
  readonly saved = new Map<number, SavedProgram>()
  /** the scan time was changed during this run */
  retuned = false
}

const SAVED = ['plcAttached', 'attached', 'runningSource', 'runningModule', 'attachFailed', 'fault', 'attachedScanMs', 'runs',
  'seedWatch', 'ownDriven', 'simDriven', 'status', 'lastFault', 'faultSource', 'uaProgram'] as const
type SavedProgram = Pick<ProgramState, (typeof SAVED)[number]>

/** Keep what is attached now. Called before anything replaces it. */
export function saveProgram(p: ProgramState, sim: Pick<SimClient, 'programChanges'>): void {
  const saved = Object.fromEntries(SAVED.map((k) => [k, p[k]])) as unknown as SavedProgram
  p.saved.set(sim.programChanges, { ...saved, runs: p.runs.map((r) => ({ ...r })) })
}

/** The run went back to where `changes` program changes had been made. The worker already runs that program. */
export function restoreProgram(p: ProgramState, ec: ProgramDeps, changes: number): void {
  // A fault and the stop that answers it are two changes with one state after them, saved under the second.
  const at = [...p.saved.keys()].filter((n) => n >= changes).sort((a, b) => a - b)
  if (!at.length) return
  Object.assign(p, p.saved.get(at[0]!))
  for (const n of at) p.saved.delete(n)
  if (p.retuned) p.attachedScanMs = 0
  p.drivenKeys = new Set([...p.ownDriven, ...p.simDriven, ...p.linkDriven])
  p.drivenRev++
  if (p.uaProgram) ec.publishToUaServer(p.uaProgram)
  else ec.updateUaServers(null, false)
  for (const cb of p.watchers) cb()
  for (const cb of p.forceWatchers) cb()
}

/** Tell the worker again who the program and the links drive. */
export function resendDriven(p: ProgramState, sim: SimClient): void {
  shipAllDriven(p, sim)
}

/** what attaching reads and drives: the document (store), the worker (sim), and the link side - an external PLC
 *  that owns the I/O, and the simulated PLC's OPC UA server that publishes the program */
export type ProgramDeps = Pick<EditorController, 'store' | 'sim' | 'commsScene' | 'publishToUaServer' | 'updateUaServers' | 'externalSession' | 'externalPlcAvailable'>

/** Another controller the simulator runs beside the default one: its share of the program (plc/controller.ts controllerRuns). */
export interface OtherRun {
  controller: string
  source: string
  instances: readonly string[]
}

/** One controller's program bound to the parts as it sees them: its own tags, without its name (partsForController). */
function bindRun(parts: SceneJSON['parts'], controller: string | null, source: string, module?: PlcModule, links?: ControllerLink[], parameters?: Record<string, TagValue>) {
  // (a module is read here and not run: one that never returns would stop the page)
  const declared = new LocalPlcLink(module ? moduleDeclarations(module.manifest) : source)
  const seen = controller === null ? parts : partsForController(parts, controller)
  const wired = wiredBindings(seen, declared, links, parameters)
  const link = declared.withBindings(wired)
  return { controller, source, module, declared, wired, link, seen }
}

/** A name of `controller`'s, as the parts and the Problems dock spell it. */
const onController = (controller: string | null, name: string): string => controllerTag(controller, name)

/** Set the program status and tell its watchers (the ST editor panel). */
export function setProgramStatus(p: ProgramState, next: ProgramStatus): void {
  p.status = next
  for (const cb of p.watchers) cb()
}

/** Who the default controller drives now. With the named links' half, that is the mirror the editor's UI reads and the
 *  set shipped to the worker (ctx.tagDriven). */
export function setDriven(p: ProgramState, sim: SimClient, driven: readonly string[]): void {
  p.ownDriven = [...driven]
  shipAllDriven(p, sim)
}

/** Who the named controllers' links drive now (controller/plcLinks.ts). */
export function setLinkDriven(p: ProgramState, sim: SimClient, driven: readonly string[]): void {
  p.linkDriven = [...driven]
  shipAllDriven(p, sim)
}

function shipAllDriven(p: ProgramState, sim: SimClient): void {
  const all = [...p.ownDriven, ...p.simDriven, ...p.linkDriven]
  p.drivenKeys = new Set(all)
  p.drivenRev++
  sim.setDrivenTags(all)
}

/** Retain unlisted elements and their declared widths before the first live
 * frame. Module declarations supply types without executing the module. */
function initialWatch(links: readonly LocalPlcLink[]): Watch {
  return lazyTable(() => {
    let all: Watch | undefined
    for (const link of links) {
      const plan = link.watchPlan()
      const table = plan ? memoryTable(plan.layout, plan.memory) : link.watch
      if (!plan) markWatchKinds(table, key => {
        const type = link.varInfo(key)?.type
        return type && type !== 'ENUM' ? watchKindOf(type) : undefined
      })
      all = all ? overlayTable(all, table) : table
    }
    return all ?? {}
  })
}

export function programWatch(p: ProgramState, live?: Watch): Watch | null {
  if (!p.plcAttached) return null
  if (live && p.seedWatch) markWatchKinds(live, p.seedWatch)
  return live ?? p.seedWatch
}

export function runProgram(
  p: ProgramState,
  ec: ProgramDeps,
  source: string | null,
  opts?: { periodSec?: number; module?: PlcModule; main?: ControllerRun },
  others: readonly OtherRun[] = [],
): { unbound: string[]; unwired: string[]; warnings: string[] } {
  // The program's own tags a part is wired to by name connect too, not only its VAR_INPUT / VAR_OUTPUT,
  // with the parts saying which way (plc/wiring.ts wiredBindings). Worked out here, where the scene is,
  // and shipped with the source so the worker's link binds exactly what these warnings describe. Each controller
  // binds to its own tags, and what is said about them names it.
  const state = ec.store.getState()
  const parts = state.scene.parts
  const links = opts?.module ? undefined : state.controller?.links
  const line = source !== null && opts?.main && state.controller && distributed(state.controller)
    ? bindMachines(opts.main, state.controller, parts) : null
  const parameters = opts?.module ? undefined : line ? line.wired.parameters : machineParameterInputs(state.controller)
  const primary = source !== null && !line ? bindRun(parts, null, source, opts?.module, links, parameters) : null
  if (!line && !opts?.module) assertMachineAssembly(parts, state.controller, primary?.declared ?? null)
  const regular = [...(primary ? [primary] : []), ...others.map(o => bindRun(parts, o.controller, o.source))]
  // Check all machine tags together. A machine on the other end of a link
  // is a consumer, and its variables must be visible in the initial watch.
  const built = line ? [...regular, {
    controller: null,
    seen: parts,
    link: {
      inputs: line.bound.flatMap(l => l.inputs), outputs: line.bound.flatMap(l => l.outputs),
      links: line.links, declaredKind: line.surface.declaredKind, aliases: line.surface.aliases,
      get watch() { return line.surface.watch },
    },
  }] : regular
  const { unbound, unwired, warnings } = bindingReport(ec, built, parameters)
  shipDriven(p, ec.sim, built)
  // The default controller wins when controllers share a global name.
  const watch = initialWatch([
    ...regular.filter(b => b.controller !== null).map(b => b.link),
    ...(line?.bound ?? (primary ? [primary.link] : [])),
  ])
  // A force names a variable of the program it was set on, and outlives Stop. An attach keeps the ones this program
  // still has with the same kind of value, and drops the rest, so nothing reports a force that holds nothing (or holds
  // the wrong type). The ones still held show on the toolbar's count; a dropped one gets a notice, since it would
  // otherwise vanish from there unexplained.
  const before = ec.sim.forces
  const kept = keptForces(before, watch)
  if (kept !== before) {
    setForces(p, ec.sim, kept)
    announceDroppedForces(ec.store, Object.keys(before).filter((k) => !(k in kept)))
  }
  // hand the programs to the worker's scan hosts; the validation compile's initial variable image seeds
  // the watch table until the first frame carries live state
  const runs = regular.map((b) => ({
    controller: b.controller,
    source: b.source,
    ...(b.module ? { module: b.module } : {}),
    ...(opts?.periodSec !== undefined ? { periodSec: opts.periodSec } : {}),
    wired: b.wired,
    instances: others.find((o) => o.controller === b.controller)?.instances ?? [],
  }))
  ec.sim.runProgram([...(line?.runs.map(r => ({ periodSec: opts?.periodSec, ...r })) ?? []), ...runs],
    line ? [...line.bound, ...regular.map(b => b.link)] : regular.length === 1 ? regular[0]!.link : regular.map(b => b.link))
  p.runs = [
    ...(line?.runs.map((r, i) => ({
      controller: r.controller, machinePlc: r.machinePlc, declared: line.declared[i]!, wired: r.wired,
    })) ?? []),
    ...regular.map(b => ({ controller: b.controller, declared: b.declared, wired: b.wired })),
  ]
  p.seedWatch = watch
  p.plcAttached = true
  p.runningModule = opts?.module ?? null
  // the OPC UA server publishes the default controller's program
  p.uaProgram = line?.bound[0] ?? primary?.link ?? null
  ec.publishToUaServer(p.uaProgram)
  return { unbound, unwired, warnings }
}

/** What the programs of `built` drive: the default controller's outputs as they are, another's with its name on. */
function outputsOf(built: readonly { controller: string | null; link: Pick<LocalPlcLink, 'outputs'> }[]): string[] {
  return built.flatMap((b) => b.link.outputs.map((o) => onController(b.controller, o)))
}

/**
 * Output ownership: while a program is attached it drives its outputs, declared or bound by wiring;
 * everything else stays hand-operable. Ship the set to the
 * worker (ctx.tagDriven) and mirror it here for the pilot's "In auto" prompt. Once per attach, and again
 * when a scene edit re-binds the program ({@link rebindProgram}).
 */
export function shipDriven(p: ProgramState, sim: SimClient, built: readonly { controller: string | null; link: Pick<LocalPlcLink, 'outputs'> }[]): void {
  p.simDriven = outputsOf(built.filter((b) => b.controller !== null))
  // with no program here for the default controller, an external PLC runs it, and its link owns that part (plcLinks.ts)
  if (built.some((b) => b.controller === null)) setDriven(p, sim, outputsOf(built.filter((b) => b.controller === null)))
  else shipAllDriven(p, sim)
}

/**
 * A scene edit while the program runs can wire a part to one of its own tags, or unwire one. A declared
 * VAR_INPUT connects the moment a part is wired to it, so a tag bound by wiring must too, not at the next
 * Play: re-bind the running program in place (its variables and timers keep their state) and move
 * ownership with it. Nothing is sent unless the bindings actually changed.
 */
export function rebindProgram(p: ProgramState, sim: SimClient, parts: SceneJSON['parts'], force = false): void {
  if (!p.plcAttached || p.runs.length === 0) return
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((name, i) => name === b[i])
  let moved = false
  for (const r of p.runs) {
    if (!r.declared.bindable.length && !r.declared.arrayPorts?.length) continue
    const controller = r.machinePlc ? null : r.controller
    const { inputs, outputs } = wiredBindings(controller === null ? parts : partsForController(parts, controller), r.declared)
    if (!force && same(inputs, r.wired.inputs) && same(outputs, r.wired.outputs)) continue
    // Only the part bindings change. The attached PLC keeps its links,
    // network-only array cells and configured machine inputs until Play.
    r.wired = { ...r.wired, inputs, outputs }
    moved = true
    sim.rebindProgram(r.wired, r.controller ?? undefined)
  }
  if (moved) shipDriven(p, sim, p.runs.map(r => ({
    controller: r.machinePlc ? null : r.controller,
    link: r.declared.withBindings(r.wired),
  })))
}

/** Run `fn`, putting the controller's name before the message of a compile error it throws, so the error says whose. */
function compiledFor<T>(controller: string, fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    // defineProperty, not assignment: under lockdown Error.prototype is frozen, and assigning a property it has throws
    if (e instanceof StError) Object.defineProperty(e, 'message', { value: `${controller}: ${e.message}` })
    throw e
  }
}

/** What the parts and the running program say about each other's tags. */
function bindingReport(ec: Pick<ProgramDeps, 'store'>, built: readonly {
  controller: string | null
  seen: SceneJSON['parts']
  link: Parameters<typeof unhandledProgramTags>[1] & Parameters<typeof checkWiring>[1]
}[], parameters?: Record<string, TagValue>): { unbound: string[]; unwired: string[]; warnings: string[] } {
  const state = ec.store.getState()
  const unbound: string[] = []
  const unwired: string[] = []
  const warnings: string[] = []
  for (const b of built) {
    const missing = unhandledProgramTags(b.seen, b.link, b.controller === null ? parameters : undefined)
    unbound.push(...missing.unbound.map((n) => onController(b.controller, n)))
    unwired.push(...missing.unwired.map((n) => onController(b.controller, n)))
    // The direction/type-aware half (plc/wiring.ts). unbound/unwired only ask whether a name is
    // mentioned somewhere, so the mistakes that survive them are exactly the ones that look fine and
    // behave wrong: two parts driving one tag (last writer wins, by part order), one tag declared as
    // two types, a BOOL wired to a numeric program var. Folded into `warnings` - the panel already
    // renders that list, and a wiring problem is the same kind of "this will not do what you meant".
    const deviceNames = b.controller === null ? state.controller?.devices?.map(d => d.name) : undefined
    for (const w of checkWiring(b.seen, b.link, deviceNames).problems) {
      warnings.push(`${w.severity === 'error' ? 'Wiring error' : 'Wiring'} - ${onController(b.controller, w.tag)}: ${w.message}`)
    }
  }
  return { unbound, unwired, warnings }
}

/** The worker compiles the edit and checks it against the live state. While the declarations stay the same, so do
 * the bindings and the published variables. Added variables move the others in the controller's memory, so the page
 * compiles the program too and sends the new layout. */
export async function applyProgram(p: ProgramState, ec: Pick<ProgramDeps, 'store' | 'sim' | 'publishToUaServer'>, warm = false): Promise<boolean | null> {
  if (p.applying || !p.plcAttached || p.runningModule || p.runs.length !== 1 || p.runs[0]!.controller !== null) return null
  const doc = ec.store.getState()
  if (programRefusal(doc) || plcModuleOf(doc)) return false
  const { stProgram, stScanMs, controller, externalPlc: setup } = doc
  const previous = p.attached
  let source: string
  try {
    const simulated = setup.controllers.filter(c => c.runsOn === 'app' && c.enabled).map(c => c.name)
    const runs = controllerRuns(stProgram, controller, stScanMs, { defaultName: setup.mainName, simulated })
    if (runs.length !== 1 || runs[0]!.controller !== null || distributed(controller)) return false
    source = runnableSource(runs[0]!.source, runs[0]!.table)
  } catch {
    return false
  }
  const next = attachedProgram(doc)
  p.applying = true
  saveProgram(p, ec.sim)
  try {
    // Stop or an explicit reload may have superseded this request.
    const superseded = () => previous !== p.attached || !p.plcAttached
    let accepted = await ec.sim.applyProgram(source, warm)
    if (superseded()) return null
    let grown: ReturnType<typeof bindRun> | undefined
    if (accepted === false) {
      try {
        grown = bindRun(ec.store.getState().scene.parts, null, source, undefined, controller?.links, machineParameterInputs(controller))
      } catch {
        return false
      }
      accepted = await ec.sim.applyProgram(source, warm, grown.link)
      if (superseded()) return null
    }
    if (!accepted) return accepted
    p.attached = next
    p.runningSource = p.faultSource = stProgram
    // Refresh the editor and native menu even when the wiring report is unchanged.
    let status = p.attachFailed ? { ...NO_PROGRAM, attached: true } : { ...p.status, warnings: [...p.status.warnings] }
    if (grown) {
      status = { ...NO_PROGRAM, attached: true, ...bindingReport(ec, [grown], machineParameterInputs(controller)) }
      p.runs[0]!.declared = grown.declared
      p.seedWatch = initialWatch([grown.link])
      p.uaProgram = grown.link
      ec.publishToUaServer(p.uaProgram)
      // A part may already name an added variable.
      rebindProgram(p, ec.sim, ec.store.getState().scene.parts)
    }
    p.attachFailed = false
    setProgramStatus(p, status)
    return true
  } finally {
    p.applying = false
  }
}

export function attachProgram(p: ProgramState, ec: ProgramDeps): void {
  // a part scene runs its part's own behavior, and the factory program targets parts that are not in it (run())
  if (ec.store.getState().focusedPartId !== null) return
  const { stProgram, stScanMs, controller, stDialect, externalPlc: setup } = ec.store.getState()
  // which controllers the simulator runs: the default one unless an external PLC runs it in its place (a second
  // controller writing its tags would fight that PLC), and every named one set to run here (core/scene/scenePlcs.ts)
  saveProgram(p, ec.sim)
  const defaultHere = !(ec.externalPlcAvailable && setup.enabled)
  const simulated = setup.controllers.filter((c) => c.runsOn === 'app' && c.enabled).map((c) => c.name)
  if (!defaultHere && simulated.length === 0) return
  // recorded whether or not it compiles: the same text is not offered for a reload again until it changes
  p.attached = attachedProgram({ stProgram, controller, stScanMs, stDialect, plcModule: ec.store.getState().plcModule })
  // A program written for a dialect this build does not have is refused before anything reads it (programRefusal).
  // Nothing ships, so exactly as with a compile error, a program from an earlier attach keeps running (and says so).
  const refusal = programRefusal({ stDialect })
  if (refusal !== null) {
    p.attachFailed = true
    setProgramStatus(p, 
      p.plcAttached ? { attached: true, unbound: [], unwired: [], warnings: [PREVIOUS_STILL_RUNNING], error: refusal } : { ...NO_PROGRAM, error: refusal },
    )
    return
  }
  const readOthers = (runs: ControllerRun[]): OtherRun[] => runs.flatMap((r) =>
    r.controller === null ? [] : [{ controller: r.controller, source: compiledFor(r.controller, () => runnableSource(r.source, r.table)), instances: r.table?.programs.map((q) => q.name) ?? [] }],
  )
  // The document's compiled program runs in place of its text (program/plcModule.ts). The text still holds the
  // programs of the other controllers.
  const given = plcModuleOf(ec.store.getState())
  if (given) {
    return attachModule(p, ec, given, defaultHere, () => simulated.length
      ? readOthers(controllerRuns(stProgram, controller, stScanMs, { defaultName: setup.mainName, simulated })) : [])
  }
  p.lastFault = null // a new run clears the last fault
  p.faultSource = stProgram
  try {
    // the program runs from its controller table (plc/controller.ts): its own, or the default one at the scan
    // time; a program whose text runs as written (no table, no PROGRAM) scans on the scan time itself. Each
    // controller the simulator runs compiles its own share of it (controllerRuns), a problem in one naming it.
    const runs = controllerRuns(stProgram, controller, stScanMs, { defaultName: setup.mainName, simulated })
    const main = runs.find((r) => r.controller === null)
    const others = readOthers(runs)
    const source = defaultHere && main ? (distributed(main.table) ? main.source : runnableSource(main.source, main.table)) : null
    const res = runProgram(p, ec, source, { periodSec: stScanMs / 1000, main }, others)
    p.fault = null // a new attach is a new run: the old fault is history (setProgramStatus below notifies)
    p.attachFailed = false
    p.runningSource = stProgram
    p.attachedScanMs = stScanMs
    // No program means every wired tag is unwritten and unread, and the wiring check says so tag by tag: dozens of
    // lines on the demo, burying the one below that says why. They describe a program that is not there, so they go.
    const empty = stProgram.trim() === '' && !controller?.devices?.length
    const warnings = empty ? [] : [...res.warnings]
    // A program with no outputs, declared or bound by wiring, drives nothing: every comms device falls back to hand
    // control, so the line just sits there. That is indistinguishable from a healthy attach
    // unless we say so, and it is the shared symptom of every way a program can go missing
    // (an unseeded room, a scene file exported without its logic, a doc still syncing).
    // (with an external PLC running the default controller, its tags are that PLC's to drive, and it says so)
    if (!defaultHere) warnings.unshift(DEFAULT_ON_PLC)
    else if (p.ownDriven.length === 0 && commsTags(ec.store.getState().scene.parts).some((t) => controllerOf(t) === null)) {
      warnings.push(
        empty
          ? 'No PLC program is attached, so every comms device is in hand control and the line will not start. Load or write a program, or operate devices by hand with C.'
          : 'This program drives no device, so every comms device stays in hand control. Wire a part to a tag the program assigns (a VAR_OUTPUT, or one of its own variables).',
      )
    }
    setProgramStatus(p, { attached: true, unbound: res.unbound, unwired: res.unwired, warnings, error: null })
  } catch (e) {
    p.attachFailed = true
    // a problem with the controller table has no line of its own to point at
    const error = e instanceof ControllerError ? `Controller: ${e.message}` : e instanceof StError ? `${e.message} (line ${e.pos.line}, col ${e.pos.col})` : String(e)
    const errorInController = e instanceof ControllerError
    // runProgram proves the program before it ships anything, so a failure reaches nothing: a program from an earlier
    // attach keeps scanning in the worker and keeps driving its devices, as a real PLC keeps running when a download
    // is refused. Say so: "not attached" over a line that is visibly still under control would be wrong.
    setProgramStatus(p, 
      p.plcAttached
        ? { attached: true, unbound: [], unwired: [], warnings: [PREVIOUS_STILL_RUNNING], error, errorInController }
        : { ...NO_PROGRAM, error, errorInController },
    )
  }
}

/** Attach a module compiled outside the app in place of the default controller's program. `defaultHere`: the simulator
 *  runs that controller. `others` reads the programs of the other ones it runs. */
function attachModule(p: ProgramState, ec: ProgramDeps, given: NonNullable<ReturnType<typeof plcModuleOf>>, defaultHere: boolean, others: () => OtherRun[]): void {
  p.lastFault = null
  p.faultSource = '' // its faults have no place in the document's text
  const refuse = (error: string): void => {
    p.attachFailed = true
    setProgramStatus(p, p.plcAttached ? { attached: true, unbound: [], unwired: [], warnings: [PREVIOUS_STILL_RUNNING], error } : { ...NO_PROGRAM, error })
  }
  if (given.state !== 'ready') return refuse(given.message)
  if (!defaultHere) return refuse('A compiled program runs on the default controller, which an external PLC runs in this project.')
  try {
    const res = runProgram(p, ec, '', { module: given.module }, others())
    p.fault = null
    p.attachFailed = false
    p.runningSource = null
    p.attachedScanMs = ec.store.getState().stScanMs
    setProgramStatus(p, { attached: true, ...res, error: null })
  } catch (e) {
    refuse(e instanceof Error ? e.message : String(e))
  }
}

/**
 * A program arrived while one is already running. Re-attach only when what we attached was
 * driving nothing and the newcomer isn't: the room's shared text arriving after a slow join, or
 * a peer pasting the logic in. Anything narrower leaves that sim dead until a manual Stop/Play;
 * anything wider would reset a working program's timers on every keystroke a peer types.
 */
export function adoptLateProgram(p: ProgramState, ec: ProgramDeps): void {
  const s = ec.store.getState()
  if (!s.running || !p.plcAttached) return
  if (p.ownDriven.length > 0) return // already driving something: leave it alone
  if (s.stProgram === (p.attached?.source ?? '') || s.stProgram.trim() === '') return
  if (s.focusedPartId !== null) return // a part scene runs its own behavior, not the factory program
  attachProgram(p, ec)
}

/** Push a scan-time edit (state.stScanMs) to the attached program: takes effect on the worker's
 *  next step, no Stop/Run needed. Driven from the store change, not called by the panel - the
 *  field edits the document, and the document is what the engine follows. */
export function syncScanPeriod(p: ProgramState, ec: Pick<EditorController, 'store' | 'sim'>): void {
  const ms = ec.store.getState().stScanMs
  if (!p.plcAttached || ms === p.attachedScanMs) return
  p.attachedScanMs = ms
  p.retuned = true
  ec.sim.setScanPeriod(ms / 1000)
}

export function stopProgram(p: ProgramState, ec: ProgramDeps): void {
  saveProgram(p, ec.sim)
  // the forces stay (SimClient.forces): the next attach checks them against its program (runProgram)
  p.plcAttached = false
  p.attached = null
  p.runningSource = null
  p.runningModule = null
  p.attachFailed = false
  p.attachedScanMs = 0
  p.seedWatch = null
  p.runs = []
  p.uaProgram = null
  ec.updateUaServers(null, false) // out of service until a program runs here again
  ec.sim.stopProgram()
  // ownership releases with the program (PROGRAM mode): every device is hand-operable again
  p.simDriven = []
  setDriven(p, ec.sim, []) // the worker drops it when already stopped - the next run starts with a fresh world
  // Custom parts read their PLC tags off the device-IO bridge and drive their own visuals from their
  // behavior; with no program left to feed those tags, the parts idle on their next step. Push the scene
  // once so an isolated part scene stays applied.
  if (ec.store.getState().running) ec.sim.update(ec.commsScene(ec.store.getState().scene)) // = forSim (viewScene.ts)
  setProgramStatus(p, NO_PROGRAM)
}

/** What a write to a running program goes through: its value image, the worker, and the held forces' watchers. */
export type PlcWriteDeps = { ec: Pick<EditorController, 'plcProgramWatch' | 'sim'>; p: ProgramState }

// A held decimal string can be a STRING or a wide integer. Keep its source
// kind across Stop without retaining the previous controller's whole watch.
const heldKinds = new WeakMap<Watch, Map<string, number>>()

/** Replace the held forces and tell what shows them. */
function setForces(p: ProgramState, sim: Pick<EditorController['sim'], 'setForces' | 'forces'>, forces: Watch, watch?: Watch | null): void {
  const prior = heldKinds.get(sim.forces)
  sim.setForces(forces)
  let kinds: Map<string, number> | undefined
  for (const key of Object.keys(forces)) {
    if (typeof forces[key] !== 'string') continue
    const kind = (watch && watchKind(watch, key)) ?? prior?.get(key)
    if (kind !== undefined) (kinds ??= new Map()).set(key, kind)
  }
  if (kinds) heldKinds.set(sim.forces, kinds)
  for (const cb of p.forceWatchers) cb()
}

function wide(kind: number | undefined): kind is typeof WATCH_KIND.I64 | typeof WATCH_KIND.U64 {
  return kind === WATCH_KIND.I64 || kind === WATCH_KIND.U64
}

function atWidth(kind: number, value: bigint): bigint {
  return kind === WATCH_KIND.I64 ? BigInt.asIntN(64, value) : BigInt.asUintN(64, value)
}

/**
 * A value for the running program: written once, or, when the variable is forced, held at it instead. One bit of a
 * forced word (`Status.3` with `Status` held) changes the bit in the held word: a one-time write would be undone by
 * the word's force before the next scan.
 */
function writeOrHold({ ec, p }: PlcWriteDeps, key: string, value: TagValue): void {
  const forces = ec.sim.forces
  if (key in forces) {
    setForces(p, ec.sim, { ...forces, [key]: value }, ec.plcProgramWatch)
    return
  }
  const bit = /^(.+)\.([0-9]+)$/.exec(key)
  const word = bit ? forces[bit[1]!] : undefined
  if (bit && word !== undefined && typeof word !== 'boolean' && typeof value === 'boolean') {
    const watch = ec.plcProgramWatch
    const next = withBit(word, Number(bit[2]), value, watch ? watchKind(watch, bit[1]!) : undefined)
    if (next !== null) setForces(p, ec.sim, { ...forces, [bit[1]!]: next }, watch)
    return
  }
  ec.sim.forceTag(key, value)
}

/** A declared 64-bit word keeps its signedness across a change to bit 63.
 * Untyped numeric tables can only represent a safe number. */
function withBit(word: number | string, n: number, on: boolean, kind?: number): number | string | null {
  if (n >= 64) return null
  if (wide(kind)) {
    const mask = 1n << BigInt(n)
    const bits = BigInt(word)
    return wideValue(atWidth(kind, on ? bits | mask : bits & ~mask))
  }
  if (typeof word !== 'number') return null
  if (n < 31 && word >= -2147483648 && word <= 4294967295) {
    const mask = 2 ** n
    return on ? (word | mask) | 0 : (word & ~mask) | 0
  }
  if (!Number.isInteger(word)) return null
  const bit = 1n << BigInt(n)
  const next = Number(on ? BigInt(word) | bit : BigInt(word) & ~bit)
  return Number.isSafeInteger(next) ? next : null
}


/** Variable names for a notice: the first few, then how many more. */
function nameList(names: readonly string[]): string {
  const shown = names.slice(0, 4).join(', ')
  return names.length > 4 ? `${shown} and ${names.length - 4} more` : shown
}

/** Tell the user which forces an attach released because its program no longer has that variable (or not as that type). */
export function announceDroppedForces(store: Pick<ProgramDeps['store'], 'showSaveNotice'>, dropped: readonly string[]): void {
  if (dropped.length === 0) return
  store.showSaveNotice('Forces released', `Released ${nameList(dropped)}: the program no longer has ${dropped.length === 1 ? 'that variable' : 'those variables'} with the same type.`)
}

/** `forces` without the ones `watch` (a program's variable image) has no value of the same kind for; the same object
 *  when none goes. */
export function keptForces(forces: Readonly<Record<string, TagValue>>, watch: Readonly<Record<string, TagValue>>): Readonly<Record<string, TagValue>> {
  const keys = Object.keys(forces)
  const previous = heldKinds.get(forces)
  const kept = keys.filter((k) => {
    const cur = currentValue(watch, k)
    if (cur === undefined) return false
    const kind = watchKind(watch, k)
    const held = forces[k]!
    if (wide(kind)) {
      if (previous?.get(k) === WATCH_KIND.STRING) return false
      if (typeof held === 'number' ? !Number.isSafeInteger(held) : typeof held !== 'string' || !/^[+-]?\d{1,20}$/.test(held)) return false
      const n = BigInt(held)
      return atWidth(kind, n) === n
    }
    if (kind === WATCH_KIND.STRING) return typeof held === 'string' && !wide(previous?.get(k))
    if (typeof held === 'string') return typeof cur === 'string'
    return (isWideDigits(cur) ? 'number' : typeof cur) === typeof held
  })
  return kept.length === keys.length ? forces : Object.fromEntries(kept.map((k) => [k, forces[k]!]))
}

/** The current value of `key` in the running image: a variable, or one bit of a word (`Status.3`). */
function currentValue(watch: Readonly<Record<string, TagValue>> | null, key: string): TagValue | undefined {
  const bit = /^(.+)\.([0-9]+)$/.exec(key)
  if (bit && watch && !(key in watch) && Number(bit[2]) >= watchBitWidth(watch, bit[1]!)) return
  const word = bit ? watch?.[bit[1]!] : undefined
  return watch?.[key] ?? (bit ? watchBit(word, Number(bit[2])) : undefined)
}

/** Is `key`, or the word it is a bit of, inside a function block? */
function insideBlock(watch: Readonly<Record<string, TagValue>> | null, key: string): boolean {
  return watch !== null && (watchReadOnly(watch, key) || watchReadOnly(watch, key.replace(/\.[0-9]+$/, '')))
}
/** Why a single write may not change `key`, or null: a block's input kept only as an edge's previous value. A force can. */
function writeRefusal(watch: Readonly<Record<string, TagValue>> | null, key: string): string | null {
  return watch !== null && watchGiven(watch, key) === 'edge' ? `'${key}' is an input its block only compares with the call before, so it can be forced but not written once` : null
}

export function togglePlcBit(deps: PlcWriteDeps, key: string): boolean {
  const { ec } = deps
  const watch = ec.plcProgramWatch
  if (!(key in ec.sim.forces) && writeRefusal(watch, key) !== null) return false
  const cur = watch?.[key]
  // The watch stores the whole word. A write to Status.3 addresses just that bit.
  const bit = /^(.+)\.([0-9]+)$/.exec(key)
  if (bit && watch && cur === undefined && Number(bit[2]) >= watchBitWidth(watch, bit[1]!)) return false
  const kind = bit && watch ? watchKind(watch, bit[1]!) : undefined
  const word = bit ? (wide(kind) ? ec.sim.forces[bit[1]!] : undefined) ?? watch?.[bit[1]!] : undefined
  const on = cur === undefined && bit ? watchBit(word, Number(bit[2])) : undefined
  if (bit && on !== undefined) {
    if (watch && insideBlock(watch, key) && !watchHoldsBits(watch, bit[1]!)) return false
    writeOrHold(deps, key, !on)
    const next = typeof word === 'number' || typeof word === 'string' ? withBit(word, Number(bit[2]), !on, kind) : null
    if (ec.sim.plcState && next !== null) ec.sim.plcState = { ...ec.sim.plcState, watch: withWatchValue(ec.sim.plcState.watch, bit[1]!, next) }
    return true
  }
  if (typeof cur !== 'boolean') return false
  // (what a forced block value is held at, which is not always what it shows)
  const held = ec.sim.forces[key]
  writeOrHold(deps, key, typeof held === 'boolean' ? !held : !cur)
  if (insideBlock(watch, key)) return true
  // the frame that carries the new value is a step away; show it now, so a second Ctrl+T reads the toggled state
  if (ec.sim.plcState) ec.sim.plcState = { ...ec.sim.plcState, watch: withWatchValue(ec.sim.plcState.watch, key, !cur) }
  return true
}

/** Keep literal digits exact until the declared width is known. Check the
 * significant length before constructing a bigint from pasted input. */
function parseWide(key: string, text: string, kind: number): { value: TagValue } | { error: string } {
  const match = /^([+-]?)(?:([0-9](?:_?[0-9])*)|2#([01](?:_?[01])*)|8#([0-7](?:_?[0-7])*)|16#([\da-f](?:_?[\da-f])*))$/i.exec(text.trim())
  if (match) {
    const [, sign, decimal, binary, octal, hex] = match
    const digits = (decimal ?? binary ?? octal ?? hex!).replaceAll('_', '').replace(/^0+/, '') || '0'
    if (digits.length <= 64) {
      const prefix = binary ? '0b' : octal ? '0o' : hex ? '0x' : ''
      const n = BigInt(prefix + digits) * (sign === '-' ? -1n : 1n)
      if (atWidth(kind, n) === n) return { value: wideValue(n) }
    }
  }
  const lo = kind === WATCH_KIND.I64 ? -(1n << 63n) : 0n
  const hi = lo + (1n << 64n) - 1n
  return { error: t(M.integer, { name: key, lo: String(lo), hi: String(hi) }) }
}

/** `text` as a value for `key` of the running program, or why it is not one. */
function parsePlcValue(watch: Readonly<Record<string, TagValue>> | null, key: string, text: string): { value: TagValue } | { error: string } {
  if (!watch) return { error: 'The program is not running' }
  const cur = currentValue(watch, key)
  if (cur === undefined) return { error: `'${key}' is not a value of the running program` }
  const kind = watchKind(watch, key)
  if (kind === WATCH_KIND.STRING) return { value: text }
  if (wide(kind)) return parseWide(key, text, kind)
  const t = text.trim()
  if (typeof cur === 'boolean') {
    if (/^(1|true|on)$/i.test(t)) return { value: true }
    if (/^(0|false|off)$/i.test(t)) return { value: false }
    return { error: `'${t}' is not 0 or 1` }
  }
  // (digits past 2^53 may be a 64-bit integer or a text of digits: what is typed says which it is written as)
  if (typeof cur === 'number' || (isWideDigits(cur) && /^[+-]?[0-9_#A-F]+$/i.test(t))) {
    const based = /^(2|8|16)#([0-9A-F_]+)$/i.exec(t)
    const value = based ? parseInt(based[2]!.replace(/_/g, ''), Number(based[1])) : Number(t.replace(/_/g, ''))
    if (t === '' || !Number.isFinite(value)) return { error: `'${t}' is not a number` }
    // A plain numeric table has no declared width. Refuse a rounded integer.
    const digits = based ? null : /^[+-]?[0-9_]+$/.test(t) ? t.replace(/_/g, '') : null
    const exact = based ? BigInt(`${based[1] === '2' ? '0b' : based[1] === '8' ? '0o' : '0x'}${based[2]!.replace(/_/g, '')}`) : digits !== null ? BigInt(digits) : null
    if (exact !== null && BigInt(value) !== exact) return { error: `'${t}' is past 2^53, and a value written while running is exact only up to there` }
    return { value }
  }
  // a text, as typed: the variable keeps as much of it as it has room for
  return { value: text }
}

/** Show a written value now: the frame that carries it back is a step away (the worker coerces it to the tag's type). */
function showWritten(ec: PlcWriteDeps['ec'], key: string, value: TagValue): void {
  // (a block's own value is shown as the next frame has it: a held input is what a call gives, not what is there now)
  if (ec.sim.plcState && key in ec.sim.plcState.watch && !insideBlock(ec.sim.plcState.watch, key)) ec.sim.plcState = { ...ec.sim.plcState, watch: withWatchValue(ec.sim.plcState.watch, key, value) }
}

export function writePlcValue(deps: PlcWriteDeps, key: string, text: string): string | null {
  const watch = deps.ec.plcProgramWatch
  if (!(key in deps.ec.sim.forces)) {
    const word = /^(.+)\.[0-9]+$/.exec(key)
    if (word && watch && watch[key] === undefined && insideBlock(watch, key) && !watchHoldsBits(watch, word[1]!)) return `'${word[1]!}' has no bits that can be written`
    const refused = writeRefusal(watch, key)
    if (refused !== null) return refused
  }
  const parsed = parsePlcValue(watch, key, text)
  if ('error' in parsed) return parsed.error
  writeOrHold(deps, key, parsed.value)
  showWritten(deps.ec, key, parsed.value)
  return null
}

/**
 * Hold a variable of the running program at a value across scans until released: `text` when given, else the value it
 * has now. The reason it was refused, or null when held.
 */
export function forcePlcValue(deps: PlcWriteDeps, key: string, text?: string): string | null {
  const { ec, p } = deps
  const watch = ec.plcProgramWatch
  const bit = /^(.+)\.[0-9]+$/.exec(key)
  if (bit && watch && watch[key] === undefined && !watchHoldsBits(watch, bit[1]!)) return `'${bit[1]!}' has no bits that can be forced`
  let value: TagValue
  if (text === undefined) {
    if (!watch) return 'The program is not running'
    const cur = currentValue(watch, key)
    if (cur === undefined) return `'${key}' is not a value of the running program`
    if (isWideDigits(cur) && watchKind(watch, key) === undefined) return `'${key}' is past 2^53, and a force holds a value that is exact only up to there`
    value = cur
  } else {
    const parsed = parsePlcValue(watch, key, text)
    if ('error' in parsed) return parsed.error
    value = parsed.value
  }
  setForces(p, ec.sim, { ...ec.sim.forces, [key]: value }, watch)
  showWritten(ec, key, value)
  return null
}

/**
 * Whether a force on `key` is held through the scans. False for a compiled program that does not hold it: it is then
 * written before and after each scan, and the program may work with another value in between.
 */
export function forceHolds(p: ProgramState, key: string): boolean {
  return p.runningModule === null || moduleHolds(p.runningModule, key)
}

/** Release one held force (`key`), or every one (no key). The program writes the variable again from its next scan. */
export function releasePlcForces({ ec, p }: PlcWriteDeps, key?: string): void {
  if (key === undefined) {
    if (Object.keys(ec.sim.forces).length > 0) setForces(p, ec.sim, {})
    return
  }
  if (!(key in ec.sim.forces)) return
  const { [key]: _released, ...rest } = ec.sim.forces
  setForces(p, ec.sim, rest)
}
