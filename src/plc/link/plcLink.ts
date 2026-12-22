import type { ControllerLink } from '../../core/controller'
import type { SignalReader } from '../../core/signalImage'
// Part signals use the same link contract for a local compiled controller
// and a remote device. A local scan runs the Rust compiler's Wasm module.

import { memoryTable, WATCH_KIND, watchLists } from '../../core/watchTable'
import { markKeySet, resolveWatchKey } from '../../core/watchKeys'
import { compatibleLayout, compile } from '../compile'
import { arrayPort, type ArrayPort } from '../arrayPorts'
import { isLongTime } from '../longTime'
import { plcParameterAccepts } from '../machineParameters'
import { coerceScalar, configuredInteger, locatedInteger, operatorTime, scalarBitWidth } from '../pou'
import { assertInRange, isInt } from '../runtime'
import { bindPorts } from './portBindings'
import { Dispatch, dispatchKernel } from '../scanDispatch'
import type { CompiledProgram, NumberCells, TagCell, TagPort, TagValue, TaskInfo, TaskRelease, VarInfo, WatchPlan } from '../types'

import {
  Aliases,
  aliasesOfProgram,
  boundNames,
  declaredAliases,
  NO_WIRED_BINDINGS,
  PLAIN_KIND,
  soleInstanceAliases,
  validateProgramLinks,
  valueKinds,
  watchAliasesOf,
  withAliases,
  type PlcLink,
  type ValueKind,
  type WiredBindings,
  type WiringProgram,
} from './plcAliases'

export {
  Aliases,
  aliasesOfProgram,
  boundNames,
  declaredAliases,
  NO_WIRED_BINDINGS,
  PLAIN_KIND,
  soleInstanceAliases,
  validateProgramLinks,
  valueKinds,
  watchAliasesOf,
  withAliases,
  type PlcLink,
  type ValueKind,
  type WiredBindings,
  type WiringProgram,
}






// one alias table per compiled program: every link a program is re-bound through (withBindings) shares it
const aliasesOf = new WeakMap<CompiledProgram, ReadonlyMap<string, string>>()



/** Some of a list's variables that are numbers in one view of the program's memory: `cells[at[k]]` is variable `of[k]`. */
interface CellRun {
  cells: NumberCells
  at: Uint32Array
  of: Uint32Array
  /** the view holds REALs: a zero has a sign, which an integer's does not */
  signed0: boolean
}

/** `ports`' cells that `pick` takes, a run for each view, each in the list's order. */
function cellRuns(ports: readonly TagPort[], pick: (cell: TagCell) => boolean): CellRun[] {
  const by = new Map<NumberCells, { at: number[]; of: number[] }>()
  ports.forEach((p, i) => {
    if (!p.cell || !pick(p.cell)) return
    let run = by.get(p.cell.cells)
    if (!run) by.set(p.cell.cells, (run = { at: [], of: [] }))
    run.at.push(p.cell.index)
    run.of.push(i)
  })
  return [...by].map(([cells, r]) => ({ cells, at: Uint32Array.from(r.at), of: Uint32Array.from(r.of), signed0: cells instanceof Float32Array || cells instanceof Float64Array }))
}

/** Which of `ports` hold text: no number in memory, and a string when read. One text beside a line's numbers must
 *  not put every number on the handle path, which measured 118 ns an input and 60 ns an output, a scan. */
function textPorts(ports: readonly TagPort[]): number[] {
  const out: number[] = []
  ports.forEach((p, i) => {
    if (p.cell === undefined && typeof p.get() === 'string') out.push(i)
  })
  return out
}

/** The inputs as a scan stores them (LocalPlcLink.cycle). */
class InputCopy {
  /** the caller's number for the inputs last looked up (PlcLink.step `inputsRev`); null when it gave none */
  rev: number | null = null
  /** each input: 1 when the inputs last looked up gave it a value */
  readonly given: Uint8Array
  /** the value last looked up, and the number it is stored as */
  readonly seen: (TagValue | undefined)[]
  readonly raw: Float64Array
  readonly runs: CellRun[]
  /** Every input is a number in memory or a text, and a scan stores the numbers: view by view, each view's in the
   *  list's order, so of two names of one variable the later one is what the scan reads, as it is through the handles.
   *  The texts follow through their handles, in the list's order: a text is never a number's variable, so the two
   *  cannot write over each other. Otherwise (one bit of a word, which may be an input beside the word) each is stored
   *  through its handle, one by one in the list's order. */
  readonly numbers: boolean
  /** the inputs that hold text, which have no number to store */
  readonly texts: number[]

  constructor(readonly ports: readonly TagPort[]) {
    const n = ports.length
    this.given = new Uint8Array(n)
    this.seen = new Array<TagValue | undefined>(n).fill(undefined)
    this.raw = new Float64Array(n)
    this.runs = cellRuns(ports, (c) => c.writes)
    this.texts = textPorts(ports)
    const text = new Set(this.texts)
    this.numbers = ports.every((p, i) => p.cell?.writes === true || text.has(i))
  }
}

interface OutputCopy {
  runs: CellRun[]
  raw: Float64Array
  texts: number[]
  ports: readonly TagPort[]
}

/** In-process backend: compile an ST program and scan it locally each tick. */
export class LocalPlcLink implements PlcLink {
  private readonly prog: CompiledProgram
  #inputs: string[] = []
  #outputs: string[] = []
  // each input's and output's handle, resolved once (CompiledProgram.port) - every scan moves every one of them, and by
  // name that was a regex and two case-insensitive lookups a tag, a scan. Rebuilt when bind() changes the lists.
  #inPorts: TagPort[] | null = null
  #outPorts: TagPort[] | null = null
  #links?: ControllerLink[]
  #linkedPorts?: { source: TagPort; target: TagPort }[]
  #applyBindings?: () => void
  #parameters?: { name: string; target: TagPort; value: TagValue }[]
  // held forces, each resolved once (see setForces): written before every scan and again after it
  #forces: { set: (v: TagValue) => void; value: TagValue }[] = []
  #forcing: Readonly<Record<string, TagValue>> | null = null
  /** bare scene tag -> the sole program instance's variable ({@link soleInstanceAliases}) */
  readonly aliases: ReadonlyMap<string, string>
  readonly arrayPorts?: readonly ArrayPort[]

  /** Splitting a line across virtual PLCs must not give every single-instance PLC the same bare tags. */
  constructor(source: string | CompiledProgram, wired: WiredBindings = NO_WIRED_BINDINGS, private readonly qualifiedOnly = false) {
    this.prog = typeof source === 'string' ? compile(source) : source
    let aliases = qualifiedOnly ? new Map<string, string>() : aliasesOf.get(this.prog)
    if (!aliases) aliasesOf.set(this.prog, (aliases = aliasesOfProgram(this.prog)))
    this.aliases = aliases
    this.arrayPorts = qualifiedOnly ? this.prog.arrayPorts?.map(p => ({ ...p, alias: undefined })) : this.prog.arrayPorts
    this.bind(wired)
  }

  get inputs(): string[] {
    return this.#inputs
  }
  get outputs(): string[] {
    return this.#outputs
  }
  /** Selecting ports alone cannot replace program links or configured machine inputs. */
  get canSelectPorts(): boolean { return !this.#links?.length && !this.#parameters?.length }

  get links(): readonly ControllerLink[] | undefined {
    return this.#links
  }

  #bindLinks(links?: readonly ControllerLink[]): void {
    if (!links?.length) {
      this.#links = this.#linkedPorts = undefined
      return
    }
    validateProgramLinks(this.prog, links)
    this.#links = links.map(({ from, to }) => ({ from, to }))
    this.#linkedPorts = links.map(({ from, to }) => ({ source: this.prog.port(from), target: this.prog.port(to) }))
  }

  #parameterInputs?: ReadonlySet<string>
  #parameter(name: string, value: TagValue) {
    const inputs = this.#parameterInputs ??= new Set(this.prog.inputs)
    const info = this.prog.varInfo(name)
    const array = arrayPort(this.arrayPorts, name)
    const declared = inputs.has(name) || (array?.dir === 'in' && name.startsWith(array.name + '['))
    if (!declared || !info || info.constant || info.location || !plcParameterAccepts(info.type, value)) {
      throw new Error(`Machine parameter "${name}" requires a compatible VAR_INPUT.`)
    }
    return { name, target: this.prog.port(name), value }
  }

  /**
   * Bind the program to the scene's wiring (see {@link WiredBindings}): its declared I/O, plus these. In
   * place, so a running program keeps every variable's value when a part is wired to it mid-run. A name
   * the program cannot bind that way - undeclared, a constant, already an input or output - is ignored,
   * so the list may come from a scene written against another version of the program.
   *
   * A bare alias ({@link aliases}) is the variable it names: a declared VAR_INPUT / VAR_OUTPUT is an input / output
   * under both names (so an output reaches the scene under both), and any other variable binds by wiring under either.
   */
  bind(wired: WiredBindings): void {
    const { inputs, outputs, bindable } = this.prog
    const bound = boundNames({ inputs, outputs, bindable, arrayPorts: this.arrayPorts }, this.aliases, wired)
    const parameters = wired.parameters && Object.entries(wired.parameters).map(([name, value]) => this.#parameter(name, value))
    this.#bindLinks(bound.links)
    this.#parameters = parameters
    this.#applyBindings = bindPorts(this.#linkedPorts, this.#parameters)
    this.#inputs = bound.inputs
    this.#outputs = bound.outputs
    this.#inPorts = this.#outPorts = null
    this.#inCopy = null
    this.#boundSignals = undefined
    this.#outCells = null
    this.#outTable = null
  }

  /** The same compiled program (and so the same variables) with other bindings, for a caller that compiled it once already. */
  withBindings(wired: WiredBindings): LocalPlcLink {
    return new LocalPlcLink(this.prog, wired, this.qualifiedOnly)
  }

  /**
   * The compiled program put back as it was when compiled (CompiledProgram.restart), behind a new link with
   * `wired`'s bindings: nothing this link held (its forces, its last outputs) goes with it. Null when the program
   * cannot restart ({@link restartable}), and then nothing has changed. This link is not to be used after it.
   */
  get restartable(): boolean {
    return this.prog.restart !== undefined
  }
  restarted(wired: WiredBindings, mode: 'cold' | 'warm' = 'cold'): LocalPlcLink | null {
    if (!this.prog.restart) return null
    this.prog.restart(mode)
    return new LocalPlcLink(this.prog, wired, this.qualifiedOnly)
  }

  /** What a scene may bind by wiring (CompiledProgram.bindable), each with its bare {@link aliases alias} when it has one. */
  get bindable(): string[] {
    return withAliases(this.prog.bindable, this.aliases)
  }
  get watch(): Readonly<Record<string, TagValue>> {
    return this.prog.watch
  }
  /**
   * The watch table with each bare {@link aliases alias} beside the variable it names, for a reader that looks values
   * up by the scene's tag names (a project test's checks). The watch table itself keeps the program's own names: two
   * rows for one variable would read as two variables.
   */
  get tagView(): Readonly<Record<string, TagValue>> {
    const watch = this.prog.watch
    if (this.aliases.size === 0) return watch
    const out: Record<string, TagValue> = { ...watch }
    for (const [bare, q] of this.aliases) {
      const v = watch[q]
      if (v !== undefined && !(bare in out)) out[bare] = v
    }
    return out
  }
  /**
   * {@link tagView}'s values under `names`, for a reader of a few of them after every step (a project test's checks).
   * The view is every value the program holds, built again each time it is read. The function returned reads each
   * name's value where the program keeps it, and answers in the order of `names`: undefined for a name the view does
   * not hold. The reader reuses its result array. A program without a watch plan returns null.
   */
  tagReader(names: readonly string[], lookup: 'tag' | 'watch' | 'trial' = 'tag'): (() => readonly (TagValue | undefined)[]) | null {
    const plan = this.watchPlan()
    if (!plan) return null
    // the program's own memory, not a copy: a read gives the value as of the last scan
    const table = memoryTable(plan.layout, plan.memory)
    // A scan trace accepts the Watch dock's spellings and unlisted block members.
    const aliases = lookup !== 'tag' ? watchAliasesOf(this.aliases) : undefined
    if (lookup !== 'tag') markKeySet(table, plan.layout)
    // a name is a watch key itself, or else the bare alias of one, as the view has it
    const keys = names.map((name) => {
      // Explicit test indexes can fall outside the public watch listing.
      if (lookup === 'watch' || (lookup === 'trial' && name.includes('['))) return resolveWatchKey(table, name, aliases)
      if (watchLists(table, name)) return name
      const q = this.aliases.get(name)
      return q !== undefined && watchLists(table, q) ? q : null
    })
    const out = new Array<TagValue | undefined>(names.length).fill(undefined)
    if (plan.refresh) {
      // the plan's memory is a copy of every value (a module's), and bringing it up to date to read a few of them
      // after each step cost 2 ms on a large one. Each is read where the program keeps it.
      const ports = keys.map((key) => (key === null ? null : this.prog.port(key)))
      return () => {
        for (let i = 0; i < ports.length; i++) out[i] = ports[i]?.get()
        return out
      }
    }
    return () => {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        if (key != null) out[i] = table[key]
      }
      return out
    }
  }
  /** the program variable a scene tag name means: its alias's target, or the name itself */
  #resolve(name: string): string {
    return this.aliases.get(name) ?? name
  }
  get memory(): Readonly<Record<string, TagValue>> {
    return this.prog.memory
  }
  /** For a host that owns this link exclusively. Other callers keep the old
   * controller and use prepareChange to obtain an independent one. */
  prepareOwnedChange(source: string): (() => LocalPlcLink | null) | undefined {
    if (this.#forcing) return
    const apply = this.prog.stageBodies?.(source)
    if (apply) return () => {
      if (this.#forcing || !apply()) return null
      return this
    }
  }

  /** Compile before touching a pending scan. Transfer state only after that scan finishes. */
  prepareChange(source: string, warm = false): (() => LocalPlcLink | null) | null {
    const layout = this.prog.stateLayout?.()
    if (!layout) return null
    const next = new LocalPlcLink(source, undefined, this.qualifiedOnly)
    if (!compatibleLayout(this.prog, next.prog, layout) || (warm && !next.prog.restart)) return null
    next.#bindLinks(this.#links)
    next.#parameters = this.#parameters?.map(({ name, value }) => next.#parameter(name, value))
    next.#applyBindings = bindPorts(next.#linkedPorts, next.#parameters)
    next.#inputs = this.#inputs
    next.#outputs = this.#outputs
    // Prepare held bodies before the pending scan finishes. setForces
    // replaces this snapshot on every operator change, including release.
    let prepared = this.#forcing
    if (prepared) next.setForces(prepared)
    return () => {
      const bytes = this.prog.captureArena!()
      if (!bytes) return null
      const current = this.#forcing
      if (!warm && current !== prepared) {
        // Bind the new holds first, then preserve the exact live image.
        next.setForces(current ?? {})
        prepared = current
      }
      next.prog.restoreArena!(bytes)
      // Warm download uses the new program's startup image and its ordinary RETAIN rules.
      if (warm) {
        next.prog.restart!('warm')
        // Restart clears program holds. Replace link-level writes too,
        // including a release of a text force while the edit was pending.
        if (current || next.#forcing) next.setForces(current ?? {})
      } else next.prog.restoreClocks!(this.prog.scanClocks!())
      return next
    }
  }

  captureLocal() {
    const forces = this.#forcing && { ...this.#forcing }
    const bytes = this.prog.captureArena?.()
    const clocks = this.prog.scanClocks?.()
    if (!bytes || !clocks) return null
    const motion = this.prog.captureMotion?.()
    return (fresh: LocalPlcLink) => {
      // Bind holds to the new program before restoring the exact paused image.
      if (forces) fresh.setForces(forces)
      fresh.prog.restoreArena!(bytes)
      if (motion) fresh.prog.restoreMotion!(motion)
      fresh.prog.restoreClocks!(clocks)
    }
  }

  /** Where {@link watch}'s values are in the program's memory (CompiledProgram.watchPlan), or null. */
  watchPlan(): WatchPlan | null {
    return this.prog.watchPlan?.() ?? null
  }

  get compactStorage(): boolean {
    return !!this.prog.compactStorage
  }

  supportsNativeWorld(): boolean {
    if (this.#forcing) return false
    if (this.prog.storedByWorld) return true
    const direct = (name: string, input: boolean) => {
      const { cell, storage } = this.prog.port(this.#resolve(name))
      if (storage?.capacity) return true
      return cell?.imageKind !== undefined && cell.imageKind <= WATCH_KIND.F64 && (!input || cell.writes)
    }
    if (!this.#inputs.every(n => direct(n, true)) || !this.#outputs.every(n => direct(n, false))) return false
    const plan = this.watchPlan()
    return !!plan && !plan.refresh
  }

  // the names the program declares for a scene, as it spells them: the watch table has each under that spelling
  #declared: Set<string> | null = null
  declaredKind(name: string): ValueKind | undefined {
    this.#declared ??= new Set([...this.prog.inputs, ...this.prog.outputs, ...this.prog.bindable])
    return this.#declared.has(name) ? PLAIN_KIND[this.prog.varInfo(name)?.type ?? ''] : PLAIN_KIND[arrayPort(this.arrayPorts, name)?.type ?? '']
  }
  /** What a variable is, by its watch-table name (CompiledProgram.varInfo). */
  varInfo(name: string): VarInfo | undefined {
    return this.prog.varInfo(this.#resolve(name))
  }
  // Operators address Watch cells in any case, including array elements outside the listing.
  // Keep scene bindings on the exact names in #resolve.
  #operatorKey?: (name: string) => string
  #operator(name: string): { target: string; info: VarInfo | undefined } {
    if (!this.#operatorKey) {
      const plan = this.watchPlan()
      const table = plan ? memoryTable(plan.layout, plan.memory) : this.watch
      if (plan) markKeySet(table, plan.layout)
      const aliases = watchAliasesOf(this.aliases)
      const rules = { elementAsSpelled: true }
      this.#operatorKey = key => resolveWatchKey(table, key, aliases, rules) ?? key
    }
    const bit = /\.(\d+)$/.exec(name)
    const key = this.#operatorKey(bit ? name.slice(0, bit.index) : name)
    let info = this.prog.varInfo(key)
    if (!info && key.includes('.')) info = this.prog.heldPinInfo?.(key)
    if (!bit) return { target: key, info }
    const target = key + bit[0]
    if (!info || info.type === 'ENUM' || !isInt(info.type) || Number(bit[1]) >= scalarBitWidth(info.type)) {
      return { target, info: undefined }
    }
    return { target, info: { type: 'BOOL' as const, constant: info.constant } }
  }
  /** The declared type an operator write or force addresses. */
  operatorInfo(name: string): VarInfo | undefined {
    return this.#operator(name).info
  }
  #memberTypes: Readonly<Record<string, string>> | null = null
  /** The declared type of a value `varInfo` does not answer for: a function block's member (`C1.CV`), by its
   *  watch-table name. Worked out for the whole program on first use. */
  memberType(name: string): string | undefined {
    return this.memoryTypes[this.#resolve(name)]
  }
  /** The declared type of every value the program holds, by its watch-table name, with no array left out for being
   *  long (CompiledProgram.memoryTypes). Worked out on first use. For a reader that needs each array's whole extent. */
  get memoryTypes(): Readonly<Record<string, string>> {
    return (this.#memberTypes ??= this.prog.memoryTypes)
  }
  /**
   * Write variables by name between scans, as an HMI or SCADA writes a PLC's tags: a Start button, a
   * setpoint. The next scan reads them. A constant is left alone, and so is a name the program does not
   * have; an input the scene feeds takes the scene's value again at the next scan, as it would on a PLC.
   */
  write(values: Readonly<Record<string, TagValue>>): void {
    this.prepareWrite(values)()
  }

  /** Resolve and validate the whole request before any controller changes its image. */
  prepareWrite(values: Readonly<Record<string, TagValue>>): () => void {
    const entries = this.#operatorEntries(values)
    return () => {
      for (const [name, value] of entries) {
        if (this.prog.writeOnce) this.prog.writeOnce(name, value)
        else this.prog.setInput(name, value)
      }
    }
  }
  #operatorEntries(values: Readonly<Record<string, TagValue>>) {
    const entries = Object.entries(values)
    for (const pair of entries) this.#prepareOperator(pair)
    return entries
  }
  #prepareOperator(entry: [string, TagValue]): void {
    const [name, value] = entry
    const { target, info } = this.#operator(name)
    if (info && info.type !== 'ENUM') {
      const { type, range } = info
      const exact = isLongTime(type) ? operatorTime(name, type, value)
        : type === 'LINT' || type === 'ULINT' || type === 'LWORD' ? locatedInteger(name, type, value) : undefined
      if (range && !info.constant) {
        if (range.exactAt) entry[1] = configuredInteger(range.exactAt, range, value, range.pos)
        else assertInRange(range, exact ?? coerceScalar(type, value), range.pos)
      }
    }
    entry[0] = target
  }
  get tasks(): readonly TaskInfo[] {
    return this.prog.tasks
  }

  /** Write one variable between scans - a toggled bit. The next scan keeps it, or, if the
   *  program drives that place, overwrites it, which is exactly what a toggle promises. */
  force(name: string, value: TagValue): void {
    const entry: [string, TagValue] = [name, value]
    this.#prepareOperator(entry)
    if (this.prog.writeOnce) this.prog.writeOnce(...entry)
    else this.prog.setInput(...entry)
  }

  /**
   * Hold variables at a value until released: the whole table, replacing the last one ({} releases them all). A held
   * value is held through the scan where the program can (CompiledProgram.hold): the program reads it whatever the
   * scene feeds and whatever it wrote. Otherwise it is written before each scan and after it. Commissioning's force,
   * as distinct from {@link force}'s one write. A name the program does not have is ignored, as {@link write} ignores it.
   */
  setForces(forces: Readonly<Record<string, TagValue>>): void {
    this.prepareForces(forces)()
  }

  /** Delay releases as well as new holds until every controller accepts the request. */
  prepareForces(forces: Readonly<Record<string, TagValue>>): () => void {
    const entries = this.#operatorEntries(forces)
    const named = Object.fromEntries(entries)
    const snapshot = entries.length ? { ...forces } : null
    return () => this.#installForces(named, snapshot)
  }

  #installForces(named: Record<string, TagValue>, snapshot: Record<string, TagValue> | null): void {
    // what the program holds itself, through the whole scan; the rest is written before and after it
    const held = this.prog.hold?.(named)
    this.#forces = Object.entries(named).filter(([name]) => !held?.has(name)).map(([name, value]) => {
      // a plain variable takes its port, as the inputs and outputs do; a struct path or one bit of a word (`Status.3`)
      // goes by name, which only setInput walks
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        const port = this.prog.port(name)
        return { set: (v: TagValue) => port.set(v), value }
      }
      return { set: (v: TagValue) => this.prog.setInput(name, v), value }
    })
    this.#forcing = snapshot
    if (this.#forcing) this.#dispatchScan()
  }

  #dispatch?: ReturnType<typeof dispatchKernel>
  #body?: () => void
  get #hasScanBindings() {
    return !!(this.#forcing || this.#linkedPorts || this.#parameters?.length)
  }

  // The Rust plan orders the compiled binding table or external port
  // callbacks, held values and the selected body. A fault ends the release.
  #dispatchScan(body?: () => void): void {
    const kernel = this.#dispatch ??= dispatchKernel((op, i) => {
      switch (op) {
        case Dispatch.Bind: this.#applyBindings!(); break
        case Dispatch.Link: {
          const { source, target } = this.#linkedPorts![i]!
          target.set(source.get()!)
          break
        }
        case Dispatch.Parameter: {
          const { target, value } = this.#parameters![i]!
          target.set(value)
          break
        }
        case Dispatch.Force: {
          const { set, value } = this.#forces[i]!
          set(value)
          break
        }
        case Dispatch.Hold: this.prog.applyHeld!(); break
        case Dispatch.Body: this.#body!(); break
        default: throw Error('Unexpected PLC scan operation')
      }
      return 0
    })
    this.#body = body
    try {
      kernel.plc_cycle(!!this.#applyBindings, this.#linkedPorts?.length ?? 0, this.#parameters?.length ?? 0,
        this.#forces.length, !!this.#forcing && !!this.prog.applyHeld, !!body)
    } finally {
      this.#body = undefined
    }
  }

  /** `inputsRev`: a number the caller changes whenever `inputs` may hold other values than at its last call. With
   *  the same number as that call, the inputs are not looked up again. Absent, they are on every call. */
  step(inputs: Readonly<Record<string, TagValue>>, dt: number, inputsRev?: number, signals?: SignalReader): Record<string, TagValue> {
    return this.cycle(inputs, () => this.prog.scan(dt), inputsRev, signals)
  }

  stepTask(index: number, inputs: Readonly<Record<string, TagValue>>, dt: number, inputsRev?: number, signals?: SignalReader, release?: TaskRelease): Record<string, TagValue> {
    return this.cycle(inputs, () => this.prog.scanTask(index, dt, release), inputsRev, signals)
  }

  taskRan(index: number): boolean {
    return this.prog.taskRan?.(index) ?? true
  }

  // Every scan stores every input it is given: the program, a force or a write may have changed the variable since
  // the last scan. A step makes several scans on the same inputs (4.5 on a line of six tasks), and looking each up
  // by name and storing it through its handle cost 118 ns an input, a scan. So an input's value is looked up once
  // for the inputs a step brings, the number it is stored as is kept, and a scan stores the numbers.
  #inCopy: InputCopy | null = null
  #boundSignals?: SignalReader
  #slots?: Int32Array
  /** Look `inputs` up: which are given a value, and the number each value is stored as, read back from a store
   *  through its handle. */
  #readInputs(c: InputCopy, inputs: Readonly<Record<string, TagValue>>, signals?: SignalReader): void {
    const names = this.#inputs
    const { given, seen, raw, ports } = c
    for (let i = 0; i < names.length; i++) {
      const v = signals ? signals.read(this.#slots![i]!) : inputs[names[i]!]
      if (v === undefined) {
        given[i] = 0
        continue
      }
      // the same value as the one last looked up is stored as the same number
      if (given[i] === 1 && Object.is(v, seen[i])) continue
      given[i] = 1
      seen[i] = v
      const cell = ports[i]!.cell
      if (!c.numbers || !cell) continue
      ports[i]!.set(v)
      raw[i] = cell.cells[cell.index]!
    }
  }

  /** Store every input that is given a value, as a scan finds them. */
  #storeInputs(c: InputCopy): void {
    const { given, seen, raw, ports } = c
    if (!c.numbers) {
      for (let i = 0; i < given.length; i++) if (given[i] === 1) ports[i]!.set(seen[i]!)
      return
    }
    for (const run of c.runs) {
      const { cells, at, of } = run
      for (let k = 0; k < at.length; k++) if (given[of[k]!] === 1) cells[at[k]!] = raw[of[k]!]!
    }
    for (const i of c.texts) if (given[i] === 1) ports[i]!.set(seen[i]!)
  }

  private cycle(inputs: Readonly<Record<string, TagValue>>, scan: () => void, inputsRev?: number, signals?: SignalReader): Record<string, TagValue> {
    const names = this.#inputs
    const inPorts = (this.#inPorts ??= names.map((n) => this.prog.port(this.#resolve(n))))
    const c = (this.#inCopy ??= new InputCopy(inPorts))
    if (signals !== this.#boundSignals) {
      this.#boundSignals = signals
      this.#slots = signals?.bind(names)
      c.rev = null
    }
    if (inputsRev === undefined || inputsRev !== c.rev) {
      c.rev = inputsRev ?? null
      this.#readInputs(c, inputs, signals)
    }
    this.#storeInputs(c)
    if (this.#hasScanBindings) this.#dispatchScan(scan)
    else scan()
    return this.#outputTable()
  }

  // each output's value as of the last scan, and the table built from them
  #outValues: (TagValue | undefined)[] = []
  #outTable: Readonly<Record<string, TagValue>> | null = null
  // The outputs as the numbers they are stored as (TagPort.cell), when every one is such a number: held against the
  // numbers of the scan before, which says the table stands without reading a value through a handle (60 ns an
  // output, a scan; 682 outputs and 4.5 scans a step on the line above). Null until they are worked out, false when
  // an output is neither a number nor a text. A text output has no number, so it is read and held against the text of
  // the scan before.
  #outCells: OutputCopy | false | null = null

  /** Whether every output holds the number it held when the table was built. */
  #outputsStand(o: OutputCopy): boolean {
    const raw = o.raw
    for (const i of o.texts) if (o.ports[i]!.get() !== this.#outValues[i]) return false
    for (const run of o.runs) {
      const { cells, at, of } = run
      if (run.signed0) {
        // 0 and -0 differ, and a NaN equals a NaN, as below
        for (let k = 0; k < at.length; k++) {
          const x = cells[at[k]!]!
          const l = raw[of[k]!]!
          if (x === l ? x === 0 && 1 / x !== 1 / l : x === x || l === l) return false
        }
      } else for (let k = 0; k < at.length; k++) if (cells[at[k]!] !== raw[of[k]!]) return false
    }
    return true
  }

  /**
   * The output image after a scan. A line's outputs are the same as the scan before on nearly every scan (a 675-output
   * program changed one on 2 steps in 1,000), and building a named table of them each time cost a quarter of the
   * program's own scan. So each output is read and held against its last value, and the table is built again only
   * when one differs. While none does, the same table is handed back: frozen, so a caller cannot write the copy the
   * next scan returns. "Differs" is by the value itself: 0 and -0 differ, and a NaN equals a NaN.
   */
  #outputTable(): Record<string, TagValue> {
    const outs = this.#outputs
    const ports = (this.#outPorts ??= outs.map((n) => this.prog.port(this.#resolve(n))))
    const o = (this.#outCells ??= ((): OutputCopy | false => {
      const texts = textPorts(ports)
      const text = new Set(texts)
      if (!ports.every((p, i) => p.cell !== undefined || text.has(i))) return false
      const raw = new Float64Array(ports.length).fill(NaN)
      return { runs: cellRuns(ports, () => true), raw, texts, ports }
    })())
    if (o && this.#outTable !== null && this.#outputsStand(o)) return this.#outTable as Record<string, TagValue>
    // a number changed, or none are held yet: the values, as before, and the numbers for the next scan
    if (o) for (const run of o.runs) for (let k = 0; k < run.at.length; k++) o.raw[run.of[k]!] = run.cells[run.at[k]!]!
    let last = this.#outValues
    let same = this.#outTable !== null && last.length === ports.length
    if (last.length !== ports.length) last = this.#outValues = new Array<TagValue | undefined>(ports.length).fill(undefined)
    for (let i = 0; i < ports.length; i++) {
      const v = ports[i]!.get()
      const l = last[i]
      if (v === l ? v === 0 && 1 / v !== 1 / (l as number) : v === v || l === l) {
        same = false
        last[i] = v
      }
    }
    if (same) return this.#outTable as Record<string, TagValue>
    const out: Record<string, TagValue> = {}
    let complete = true
    for (let i = 0; i < outs.length; i++) {
      const v = last[i]
      if (v !== undefined) out[outs[i]!] = v
      else complete = false
    }
    if (complete) markKeySet(out, outs)
    this.#outTable = Object.freeze(out)
    return out
  }
}
