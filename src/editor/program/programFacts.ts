// Everything the Problems panel asks of the program (editor/problems.ts), as plain data: what the checker found, and
// for each controller the simulator runs, what its program declares and whether it compiles. Working it out reads
// and compiles the whole program, so the panel asks a worker for it (programWorkerClient.ts); the checks that weigh
// it against the scene's parts stay on the page, where the parts and their packages are.
//
// `programFactsOf` is the one way to get the facts: the worker calls it, and so does the page when it cannot wait
// (the agent's get_problems, a unit test).

import type { Controller } from '../../core/controller'
import type { ArrayPort } from '../../plc/arrayPorts'
import { controllerDiagnostics, controllerRuns, controllerSource, runnableSource, type ControllerDiagnostics } from '../../plc/controller'
import { compile } from '../../plc/compile'
import { controllerCompiler } from '../../plc/controllerCompiler'
import { machineRuns } from '../../plc/machineControllers'
import { deviceProgram } from '../../plc/deviceLink'
import { LocalPlcLink, valueKinds, type ValueKind } from '../../plc/link/plcLink'
import { moduleDeclarations, type PlcModule } from '../../plc/moduleManifest'
import { surfaceOf, type ProgramSurface } from '../../plc/programSurface'
import { StError, type CompiledProgram, type TaskInfo } from '../../plc/types'

/** What to work the facts out for. */
export interface FactsArgs {
  /** the program's text; '' when there is none to read (none written, or a dialect this build does not have) */
  source: string
  /** the table it runs from (plc/controller.ts `controllerFor`), or null when its text runs as written */
  controller: Controller | null
  /** the default controller's name, which a task may spell */
  defaultName?: string
  /** the named controllers the simulator runs */
  simulated: readonly string[]
  /** the tags the scene's parts are wired to, by controller ('' the default one): the names whose kind is asked */
  tags: Readonly<Record<string, readonly string[]>>
  /** the compiled program that runs in place of the text, answered from its manifest: the text is then not read */
  module?: PlcModule
}

export type { ValueKind }

/** One controller's program, as it compiles. */
export interface RunFacts {
  /** what it offers the scene; null when it does not compile */
  surface: ProgramSurface | null
  /** the kind of each asked tag the program holds a value for, by the tag as asked */
  kinds: Record<string, ValueKind>
  tasks: TaskInfo[]
  /** why it does not compile, with the place in its text when the compiler gave one */
  error: { message: string; offset?: number } | null
}

export interface ProgramFacts {
  /** every problem the checker found in the program and its table */
  check: ControllerDiagnostics
  /** the controller of each share of the table that runs (plc controllerRuns); null is the default one */
  runControllers: (string | null)[]
  /** the default controller's program; null when there is no program text. `intervals` is where each task's INTERVAL
   *  is written, for a program that declares its own CONFIGURATION */
  main: (RunFacts & { intervals: Record<string, number> }) | null
  /** each other controller the simulator runs, when the default one's program compiles */
  others: ({ controller: string } & RunFacts)[]
}

const NO_PROBLEMS: ControllerDiagnostics = { source: [], controller: [] }

/** how a text is compiled: the page keeps one copy for all its readers (compiledProgram.ts), the worker its own */
export type Build = (text: string) => { program: CompiledProgram | null; error: unknown }

const compileNow: Build = (text) => {
  try {
    return { program: compile(text), error: null }
  } catch (error) {
    return { program: null, error }
  }
}

// The checker's answer is kept against what was checked: the panel collects on every scene commit, and a commit that
// leaves the program alone must not check it again. The table is compared by value (the default one is minted fresh).
let checked: { key: string; backend: ReturnType<typeof controllerCompiler>; found: ControllerDiagnostics } | null = null
function checkedFor(source: string, controller: Controller | null, defaultName: string | undefined): ControllerDiagnostics {
  const key = JSON.stringify([controller, source, defaultName ?? null])
  const backend = controllerCompiler()
  if (checked?.key !== key || checked.backend !== backend) {
    checked = { key, backend, found: controllerDiagnostics(source, controller, defaultName !== undefined ? { defaultName } : {}) }
  }
  return checked.found
}

function runFacts(build: () => { program: CompiledProgram | null; error: unknown }, tags: readonly string[], qualifiedOnly = false): RunFacts {
  let built: { program: CompiledProgram | null; error: unknown }
  try {
    built = build()
  } catch (error) {
    built = { program: null, error }
  }
  const { program, error } = built
  if (!program) {
    const message = error instanceof Error ? error.message : String(error)
    return { surface: null, kinds: {}, tasks: [], error: error === null ? null : { message, ...(error instanceof StError ? { offset: error.pos.offset } : {}) } }
  }
  // (from each tag's declaration where that says, and the value table only for one it cannot answer: plcLink.ts)
  const kindOf = valueKinds(new LocalPlcLink(program, undefined, qualifiedOnly))
  const kinds: Record<string, ValueKind> = {}
  for (const tag of tags) {
    const kind = kindOf(tag)
    if (kind !== undefined) kinds[tag] = kind
  }
  return { surface: surfaceOf(program), kinds, tasks: program.tasks.map((t) => ({ ...t, programs: [...t.programs] })), error: null }
}

function runFactsForText(text: string, build: Build, tags: readonly string[], qualifiedOnly = false): RunFacts {
  if (build === compileNow && !qualifiedOnly) {
    const fast = controllerCompiler()?.surface(text, tags)
    if (fast) return { surface: fast.surface, kinds: fast.kinds, tasks: fast.tasks, error: null }
  }
  return runFacts(() => build(text), tags, qualifiedOnly)
}

/** Read the same separate programs as Play. A device's variables enter the project
 * under their bound machine or PLC name, even if the supervisor has no source. */
export function lineFacts(source: string, table: Controller, tags: readonly string[], build: Build = compileNow): RunFacts {
  const surface: ProgramSurface = { inputs: [], outputs: [], bindable: [], aliases: [], vars: {}, wide: {} }
  const arrays: ArrayPort[] = []
  const kinds: Record<string, ValueKind> = {}
  const tasks: TaskInfo[] = []
  try {
    const runs = machineRuns({ source, controller: null, table }, table)
    for (const run of runs) {
      const data = runFacts(() => {
        const built = build(run.source)
        return run.device && built.program ? { program: deviceProgram(built.program, run.device), error: null } : built
      }, tags, !run.projectAliases)
      if (!data.surface) return data
      const own = data.surface
      surface.inputs.push(...own.inputs)
      surface.outputs.push(...own.outputs)
      surface.bindable.push(...own.bindable)
      for (const port of own.arrayPorts ?? []) arrays.push(run.projectAliases ? port : { ...port, alias: undefined })
      if (run.projectAliases) surface.aliases.push(...own.aliases)
      Object.assign(surface.vars, own.vars)
      Object.assign(surface.wide, own.wide)
      Object.assign(kinds, data.kinds)
      for (const task of data.tasks) tasks.push(run.machinePlc ? { ...task, name: run.machinePlc + '::' + task.name } : task)
    }
    if (arrays.length) surface.arrayPorts = arrays
    return { surface, kinds, tasks, error: null }
  } catch (error) {
    return { surface: null, kinds: {}, tasks: [], error: { message: error instanceof Error ? error.message : String(error) } }
  }
}

/** Where each task's INTERVAL value is written, in a program that declares its own CONFIGURATION. */
function intervalsOf(source: string): Record<string, number> {
  const sec = controllerCompiler()?.sections(source)
  return sec && !sec.hasError ? sec.intervals : {}
}

/** The facts for `args`. `build` compiles a text (kept, on the page, in the copy its other readers use). */
export function programFactsOf(args: FactsArgs, build: Build = compileNow): ProgramFacts {
  const { source, controller } = args
  if (args.module) {
    const { manifest } = args.module
    const main = runFacts(() => ({ program: moduleDeclarations(manifest), error: null }), args.tags[''] ?? [])
    return { check: NO_PROBLEMS, runControllers: [null], main: { ...main, intervals: {} }, others: [] }
  }
  const check = source.trim() !== '' || controller ? checkedFor(source, controller, args.defaultName) : NO_PROBLEMS
  // Each controller the simulator runs compiles its own share of the program, as Play runs it (plc/controller.ts
  // controllerRuns): the default one's is the program, and each other one's is checked against its own tags.
  const runs = controller ? controllerRuns(source, controller, 0, { ...(args.defaultName !== undefined ? { defaultName: args.defaultName } : {}), simulated: [...args.simulated] }) : []
  const mainTable = runs.find((r) => r.controller === null)?.table ?? controller
  const main = mainTable?.devices?.length ? lineFacts(source, mainTable, args.tags[''] ?? [], build)
    : !source.trim() ? null : runFactsForText(controllerSource(source, mainTable), build, args.tags[''] ?? [])
  const periodic = main?.tasks.some((t) => t.kind === 'periodic') ?? false
  const others: ProgramFacts['others'] = []
  if (main?.surface) {
    for (const r of runs) {
      if (r.controller === null) continue
      others.push({ controller: r.controller, ...runFactsForText(runnableSource(r.source, r.table), build, args.tags[r.controller] ?? []) })
    }
  }
  return {
    check,
    runControllers: runs.map((r) => r.controller),
    main: main ? { ...main, intervals: main.surface && !controller && periodic ? intervalsOf(source) : {} } : null,
    others,
  }
}
