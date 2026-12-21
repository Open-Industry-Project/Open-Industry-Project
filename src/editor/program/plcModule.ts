// The open document's compiled program (core/project/projectModule.ts), as whatever runs or reads it asks for it. One
// answer for Play, the project's tests, the Inspector and Problems, so none of them runs the program text when the
// document holds a module.

import type { HeldModule, ProjectModule } from '../../core/project/projectModule'
import { moduleOf, type PlcModule } from '../../plc/moduleManifest'

/** The document's fields this reads. */
export interface ModuleDoc {
  readonly plcModule: ProjectModule | null
  readonly plcModuleHeld: HeldModule | null
}

export type PlcModuleState = { state: 'ready'; module: PlcModule } | { state: 'held' | 'failed'; message: string }

const read = new WeakMap<ProjectModule, PlcModuleState>()

/** The module the document runs in place of its program text, why it cannot, or null when it holds none. */
export function plcModuleOf(doc: ModuleDoc): PlcModuleState | null {
  const held = doc.plcModuleHeld
  if (held) {
    if (held.error !== undefined) return { state: 'failed', message: `The compiled program in this shared project cannot be read: ${held.error}` }
    return {
      state: 'held',
      message:
        held.key === null
          ? `The compiled program “${held.name}” is still arriving.`
          : `The compiled program “${held.name}” was put in this shared project by someone else, and has not been allowed to run here.`,
    }
  }
  const m = doc.plcModule
  if (!m) return null
  let state = read.get(m)
  if (!state) {
    try {
      state = { state: 'ready', module: moduleOf(m) }
    } catch (e) {
      state = { state: 'failed', message: `The compiled program “${m.name}” cannot be run: ${e instanceof Error ? e.message : String(e)}` }
    }
    read.set(m, state)
  }
  return state
}

/** The module itself, for a reader that only asks what it declares; undefined when there is none it can read. */
export function readyModule(doc: ModuleDoc): PlcModule | undefined {
  const m = plcModuleOf(doc)
  return m?.state === 'ready' ? m.module : undefined
}
