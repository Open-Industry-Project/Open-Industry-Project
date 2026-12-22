// A run for the Rust world, or one read from its recording, carries its module as a project file does.
import { projectModule, type ProjectModule } from '../core/project/projectModule'
import { moduleOf, type PlcModule } from './moduleManifest'

const wired = new WeakMap<PlcModule, ProjectModule>()

export function wireModule(m: PlcModule | ProjectModule): ProjectModule {
  if ('data' in m) return m
  let out = wired.get(m)
  if (!out) wired.set(m, (out = projectModule('program', m.wasm, m.given)))
  return out
}

const hosted = new WeakMap<ProjectModule, PlcModule>()

/** The module as the script worker's host takes it. */
export function hostModule(m: PlcModule | ProjectModule): PlcModule {
  if (!('data' in m)) return m
  let out = hosted.get(m)
  if (!out) hosted.set(m, (out = moduleOf(m)))
  return out
}

export function wireRuns<R extends { module?: PlcModule | ProjectModule }>(runs: readonly R[]): R[] {
  return runs.map((r) => (r.module ? { ...r, module: wireModule(r.module) } : r))
}
