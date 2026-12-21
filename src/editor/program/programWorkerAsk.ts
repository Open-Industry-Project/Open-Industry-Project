// What the page asks the program worker, and what it answers (program.worker.ts, programWorkerClient.ts). The work
// itself is here, as functions of the ask, so the worker and the page's fallback run the same code.

import type { Controller } from '../../core/controller'
import { controllerDiagnostics, controllerFor, controllerSource, declaresConfiguration, defaultController, topLevelStatements, type ControllerDiagnostics } from '../../plc/controller'
import { compile } from '../../plc/compile'
import { controllerCompiler } from '../../plc/controllerCompiler'
import type { PlcModule } from '../../plc/moduleProgram'
import { surfaceOf, type ProgramSurface } from '../../plc/programSurface'
import type { SourceEdit } from '../../plc/sourceEdit'
import { lineFacts, programFactsOf, type Build, type FactsArgs, type ProgramFacts } from './programFacts'

/** The program as the store holds it: its text, the scene's controller table (null: the default one) and scan time. */
export interface ProgramAsk {
  source: string
  controller: Controller | null
  scanMs: number
  /** the compiled program that runs in place of the text: answered from its manifest, on the page */
  module?: PlcModule
}
/** ...and, for a check, the default controller's name, which a task may spell (plc controllerDiagnostics). */
export interface CheckAsk extends ProgramAsk {
  defaultName?: string
}

/** ...and, for the Problems panel's facts (programFacts.ts), what they are asked about. `compose` is false for a
 *  program in a dialect this build does not read: it runs from no table, and its text is not sent. */
export interface FactsAsk extends ProgramAsk, Omit<FactsArgs, 'source' | 'controller' | 'module'> {
  compose: boolean
}
/** The facts, with the table the program was read under (plc/controller.ts `controllerFor`). */
export interface FactsAnswer {
  facts: ProgramFacts
  table: Controller | null
}

export interface TableFacts {
  shown: Controller
  ownConfiguration: boolean
  problems: string[]
}

export function tableFactsOf(source: string, controller: Controller | null, scanMs: number, defaultName: string): TableFacts {
  const running = controllerFor(source, controller, scanMs)
  return {
    shown: controller ?? running ?? defaultController(source, scanMs),
    ownConfiguration: !controller && declaresConfiguration(source),
    problems: running ? controllerDiagnostics(source, running, { defaultName }).controller : [],
  }
}

export interface OrganizerAsk extends ProgramAsk { defaultName: string }
export function organizerOfAsk({ source, controller, scanMs, defaultName }: OrganizerAsk) {
  return { bodyRuns: topLevelStatements(source), table: tableFactsOf(source, controller, scanMs, defaultName) }
}

/** What the worker is asked: what the program offers the scene, every problem it and its table have, or all the
 *  Problems panel asks of it. */
export type ProgramRequest = ({ kind: 'surface' } & ProgramAsk) | ({ kind: 'check' } & CheckAsk) |
  ({ kind: 'facts' } & FactsAsk) | ({ kind: 'organizer' } & OrganizerAsk)
/** A snapshot starts a session. Otherwise use the last acknowledged dispatch
 * as a base, with a single UTF-16 replacement when the source changed. */
export type ProgramMessage = { [K in ProgramRequest['kind']]: Omit<Extract<ProgramRequest, { kind: K }>, 'source'> }[ProgramRequest['kind']] &
  { id: number } & ({ source: string; base?: never; edit?: never } | { source?: never; base: number; edit?: SourceEdit })
/** Its answer to each. A surface is null when the program does not compile. */
export interface ProgramAnswers {
  surface: ProgramSurface | null
  check: ControllerDiagnostics
  facts: FactsAnswer
  organizer: ReturnType<typeof organizerOfAsk> | null
}
export type ProgramReply = { id: number; elapsedMs?: number; backend?: 'native' | 'wasm' } & (
  | { kind: 'surface'; answer: ProgramSurface | null }
  | { kind: 'check'; answer: ControllerDiagnostics }
  | { kind: 'facts'; answer: FactsAnswer }
  | { kind: 'organizer'; answer: ProgramAnswers['organizer'] }
  | { kind: 'failed' }
  | { kind: 'resync' }
)

/** The text `ask` compiles: the program with its controller table, as Play runs it. Working the table out reads the
 *  whole program, which is why the worker does it and not the page. */
export function compiledText(ask: ProgramAsk): string {
  return controllerSource(ask.source, controllerFor(ask.source, ask.controller, ask.scanMs))
}

/** What the program offers the scene, or null when it does not compile (the Problems panel says why). `build` is
 *  how the text is compiled: the worker's own compile, or the page's kept copy. */
export function surfaceOfAsk(ask: ProgramAsk, build: (text: string) => ReturnType<typeof compile> | null = compile): ProgramSurface | null {
  try {
    if (ask.controller?.devices?.length) return lineFacts(ask.source, ask.controller, [],
      text => ({ program: build(text), error: null })).surface
    const text = compiledText(ask)
    if (build === compile) {
      const fast = controllerCompiler()?.surface(text)
      if (fast) return fast.surface
    }
    const program = build(text)
    return program ? surfaceOf(program) : null
  } catch {
    return null
  }
}

/** What the Problems panel asks of the program. `build` is how a text is compiled (programFacts.ts Build). */
export function factsOfAsk(ask: FactsAsk, build?: Build): FactsAnswer {
  const table = ask.compose ? controllerFor(ask.source, ask.controller, ask.scanMs) : null
  const args: FactsArgs = { source: ask.source, controller: table, ...(ask.defaultName !== undefined ? { defaultName: ask.defaultName } : {}), simulated: ask.simulated, tags: ask.tags }
  return { facts: programFactsOf(args, build), table }
}

/** Every problem the program and its table have, as the text editor's gutter lists them. */
export function checkOfAsk(ask: CheckAsk): ControllerDiagnostics {
  const table = controllerFor(ask.source, ask.controller, ask.scanMs)
  return controllerDiagnostics(ask.source, table, ask.defaultName !== undefined ? { defaultName: ask.defaultName } : {})
}
