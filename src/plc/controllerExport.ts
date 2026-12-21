// One controller's program, as the file that goes onto that PLC.

import type { Controller } from '../core/controller'
import { controllerRuns, plcOfProgram } from './controller'
import { controllerCompiler } from './controllerCompiler'

export interface ControllerExport {
  /** the controller's program: the blocks it keeps, in the order the program has them */
  source: string
  /** its own tasks and instances, with no controller named on them */
  table: Controller | null
  /** the POUs left out, as named in the program */
  dropped: string[]
}

/** A controller that runs no program instance: there is nothing to put on its PLC. Not a compile error, so it is said
 *  differently (a program that does not compile is the code editor's to point at). */
export class NothingToExportError extends Error {}

/** The controllers a task table gives a program instance, besides the default one, as first spelled: the ones with a
 *  file of their own to export. */
export function exportableControllers(table: Controller | null | undefined, defaultName?: string): string[] {
  if (!table) return []
  const isDefault = (n: string): boolean => defaultName !== undefined && n.toLowerCase() === defaultName.toLowerCase()
  const out: string[] = []
  for (const p of table.programs) {
    const plc = plcOfProgram(table, p)
    if (plc !== undefined && !isDefault(plc) && !out.some((n) => n.toLowerCase() === plc.toLowerCase())) out.push(plc)
  }
  return out
}

/** The controllers a task table names besides the default one, as first spelled. */
export function tableControllers(table: Controller | null | undefined, defaultName?: string): string[] {
  const out: string[] = []
  const isDefault = (n: string): boolean => defaultName !== undefined && n.toLowerCase() === defaultName.toLowerCase()
  for (const plc of [...(table?.tasks ?? []).map((t) => t.plc), ...(table?.programs ?? []).map((p) => (table ? plcOfProgram(table, p) : undefined))]) {
    if (plc !== undefined && !isDefault(plc) && !out.some((n) => n.toLowerCase() === plc.toLowerCase())) out.push(plc)
  }
  return out
}

/**
 * Controller `plc`'s program (null: the default one). Throws when the controller runs no program instance.
 */
export function controllerExport(source: string, table: Controller | null | undefined, scanMs: number, plc: string | null, defaultName?: string): ControllerExport {
  const runs = controllerRuns(source, table, scanMs, { ...(defaultName !== undefined ? { defaultName } : {}), simulated: tableControllers(table, defaultName) })
  const run = runs.find((r) => (plc === null ? r.controller === null : r.controller?.toLowerCase() === plc.toLowerCase()))
  if (!run || (run.table !== null && run.table.programs.length === 0)) {
    throw new NothingToExportError(`${plc ?? defaultName ?? 'The default controller'} runs no program instance, so there is nothing to export for it.`)
  }
  const roots = (run.table?.programs ?? []).flatMap((p) => (p.type !== undefined ? [p.type] : []))
  const res = controllerCompiler()?.queryJson<{ source: string; dropped: string[] }>(2, run.source, { kind: 'controllerExport', roots })
  return {
    source: res?.source ?? `${run.source.trim()}\n`,
    table: run.table,
    dropped: res?.dropped ?? [],
  }
}
