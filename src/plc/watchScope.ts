// Which watch-table entry a name written in the program text stands for, read in the POU it is written in.
// Names compare as IEC compares them, ignoring case.

import { controllerCompiler } from './controllerCompiler'

/** One running instance of a PROGRAM type: the controller table's (core/controller.ts) or a CONFIGURATION's. An
 *  instance with no type runs the code outside every POU. */
export interface WatchInstance {
  name: string
  type?: string | null
}

/** A PROGRAM that runs as several instances: where its header is, the instances in run order, and the one monitored. */
export interface MonitoredProgram {
  type: string
  /** offset of its PROGRAM keyword */
  start: number
  instances: string[]
  monitored: string
}

/** Resolves a name written at an offset of `source` to the watch key it is published under, or null when the running
 *  controller publishes nothing for it there. */
export interface WatchScopes {
  keyAt(offset: number, name: string): string | null
  /** the programs that run as several instances, for saying which one the values are */
  shared: MonitoredProgram[]
}

interface RawScopeResult {
  pous: { kind: 'program' | 'block'; start: number; end: number; locals: string[]; instance: string | null }[]
  shared: MonitoredProgram[]
  configPrograms: { name: string; type: string | null }[]
}

const EMPTY_SCOPES: WatchScopes = { shared: [], keyAt: (_offset, name) => name }

/**
 * The watch scopes of a program text run by `instances`, with `picked` the instance chosen for a PROGRAM type that runs
 * as several (keyed by the type upper-cased). Text that does not parse yet reads every name as its own key, as the
 * code outside every POU does.
 */
export function watchScopes(source: string, instances: readonly WatchInstance[], picked: Readonly<Record<string, string>> = {}): WatchScopes {
  const data = controllerCompiler()?.queryJson<RawScopeResult>(1, source, { instances, picked })
  if (!data) return EMPTY_SCOPES
  const pous = data.pous.map((p) => ({
    kind: p.kind,
    start: p.start,
    end: p.end,
    locals: new Set(p.locals),
    instance: p.instance,
  }))
  return {
    shared: data.shared,
    keyAt(offset, name) {
      const pou = pous.find((p) => offset >= p.start && offset < p.end)
      if (!pou) return name
      const dot = name.search(/[.[]/)
      const root = (dot < 0 ? name : name.slice(0, dot)).toUpperCase()
      if (!pou.locals.has(root)) return name
      return pou.kind === 'program' && pou.instance !== null ? `${pou.instance}.${name}` : null
    },
  }
}

/** The program instances a text runs under `controller`: the table's, else the text's own CONFIGURATION's, else none
 *  (a text with no PROGRAM runs as the code outside every POU). */
export function watchInstances(source: string, controller: { programs: readonly WatchInstance[] } | null | undefined): WatchInstance[] {
  if (controller) return controller.programs.map((p) => ({ name: p.name, type: p.type ?? null }))
  const data = controllerCompiler()?.queryJson<RawScopeResult>(1, source, { instances: [], picked: {} })
  return (data?.configPrograms ?? []).map((p) => ({ name: p.name, type: p.type }))
}
