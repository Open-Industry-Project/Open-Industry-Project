// Whether the program a running sim is executing is still the one the document holds, which is what the PLC dock's
// Reload offers to fix (commands.ts `sim.reloadProgram`).
//
// Reload restarts the program. Apply changes only the code and updates the
// attach record after the worker confirms that it kept the running state.
//
// Pure, so the rule is testable without a sim worker; the controller holds the record (editor/controller.ts).

import { sameController, type Controller } from '../../core/controller'
import { dialectRefusal, isKnownDialect } from '../../core/dialect'
import type { ProjectModule } from '../../core/project/projectModule'
import { controllerFor } from '../../plc'

/** What the controller last tried to attach: the document's program inputs, as they were at that moment. */
export interface AttachedProgram {
  readonly source: string
  /** the program's own controller table, or null when it has none */
  readonly controller: Controller | null
  /**
   * The scan time the attach baked into the program, or null when a later scan-time edit still reaches it. A program
   * with no table of its own that declares a PROGRAM runs from the default table, whose one task carries the scan time
   * as its interval, and the live retune (the worker's setScanPeriod) only moves the period of a program with no tasks.
   * So for that shape a scan-time edit is an edit the running program does not have yet; for any other it is not.
   */
  readonly bakedScanMs: number | null
  /** the program's dialect (core/dialect.ts), absent for IEC */
  readonly dialect?: string
  /** the compiled program that ran in its place, by object; absent for none */
  readonly module?: ProjectModule
}

/** The document fields a program attach reads. */
export interface ProgramInputs {
  readonly stProgram: string
  readonly controller: Controller | null
  readonly stScanMs: number
  /** absent = IEC */
  readonly stDialect?: string
  readonly plcModule?: ProjectModule | null
}

/**
 * Why the document's program must not be attached at all, or null when it may be. A program written for a dialect this
 * build does not have (core/dialect.ts) is refused before anything reads it: compiling it as IEC would report errors
 * that are not in it, or run whatever part of it happened to parse.
 */
export function programRefusal(doc: Pick<ProgramInputs, 'stDialect'>): string | null {
  return doc.stDialect !== undefined && !isKnownDialect(doc.stDialect) ? dialectRefusal(doc.stDialect) : null
}

/** Record an attach attempt. Called whether or not it compiles: a program that failed to attach is not out of date
 *  until the author changes it, because reloading the same text would fail the same way. */
export function attachedProgram(doc: ProgramInputs): AttachedProgram {
  const baked = doc.controller === null && controllerFor(doc.stProgram, null, doc.stScanMs) !== null
  return {
    source: doc.stProgram,
    controller: doc.controller,
    bakedScanMs: baked ? doc.stScanMs : null,
    ...(doc.stDialect !== undefined ? { dialect: doc.stDialect } : {}),
    ...(doc.plcModule ? { module: doc.plcModule } : {}),
  }
}

/**
 * Would a reload run anything different? True when the document's program, its controller table, its dialect or a
 * scan time the attach baked in has changed since the last attempt, and when nothing is attached at all (`attached`
 * null: the PLC dropped the program on a runtime fault, which forgets the record). Only meaningful while the sim runs.
 */
export function programOutOfDate(attached: AttachedProgram | null, doc: ProgramInputs): boolean {
  if (!attached) return true
  if ((doc.plcModule ?? undefined) !== attached.module) return true
  // the text beside a compiled program is not what runs, so an edit to it is nothing to reload
  if (attached.module) return false
  if (doc.stProgram !== attached.source) return true
  if (doc.stDialect !== attached.dialect) return true
  if (doc.controller !== attached.controller && !sameController(doc.controller, attached.controller)) return true
  return attached.bakedScanMs !== null && doc.stScanMs !== attached.bakedScanMs
}

/** Why the running sim cannot take the document's program again, or null when it can. */
export type ReloadBlocker = 'stopped' | 'external' | 'partScene'
