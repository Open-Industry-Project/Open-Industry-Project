// A machine takes its PROGRAMs and the definitions they use. Tasks and running instances
// belong to the destination. Implemented in engine/plc-compiler/src/query/machine_tools.rs.

import { controllerCompiler } from './controllerCompiler'

interface MachineTag {
  name: string
  direction: 'input' | 'output' | 'local'
  /** An expression bound needs the compiled program to establish its length. */
  length?: number | null
}

type TagsResult = { ok: true; tags: MachineTag[]; types: Record<string, string> } | { ok: false; error: string }
type SourceResult = { ok: true; source: string } | { ok: false; error: string }

function requireCompiler() {
  const c = controllerCompiler()
  if (!c) throw new Error('PLC Rust compiler is not loaded')
  return c
}

/** The variables that can cross the part bus (pou.ts). */
export function machineTags(source: string, type: string, types?: Map<string, string>): MachineTag[] {
  const res = requireCompiler().queryJson<TagsResult>(6, source, { kind: 'tags', type })
  if (!res) throw new Error('PLC Rust compiler is not loaded')
  if (!res.ok) throw new Error(res.error)
  if (types) for (const [k, v] of Object.entries(res.types)) types.set(k, v)
  return res.tags
}

/** Extract the machine, leaving line logic and task assignments in the project. */
export function machineSource(source: string, type: string | readonly string[]): string {
  const types = typeof type === 'string' ? [type] : [...type]
  const res = requireCompiler().queryJson<SourceResult>(6, source, { kind: 'source', types })
  if (!res) throw new Error('PLC Rust compiler is not loaded')
  if (!res.ok) throw new Error(res.error)
  return res.source
}

/** A second placement uses the definitions already in the project. Leave the existing
 *  source byte for byte, including any statements that must follow the last POU. */
export function mergeMachineSource(destination: string, portable: string, type: string | readonly string[]): string {
  const types = typeof type === 'string' ? [type] : [...type]
  const res = requireCompiler().queryJson<SourceResult>(6, destination, { kind: 'merge', portable, types })
  if (!res) throw new Error('PLC Rust compiler is not loaded')
  if (!res.ok) throw new Error(res.error)
  return res.source
}
