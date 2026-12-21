// `compile`: a program's text to a program a host can scan.
//
// Every program runs on the Rust PLC host (engine/plc-host, docs/plc-typed-storage.md): its variables in one
// typed arena, its bodies compiled as WebAssembly modules. A construct the emitter cannot write refuses
// the program (TypedUnsupported, which names the construct).

import { controllerCompiler } from './controllerCompiler'
import { cachedBuildFailure, recordBuildFailure, sourceIssues } from './sourceProgram'
import { StError, TypedUnsupported, type CompiledProgram } from './types'

/** Check `source` and build it with the installed Rust PLC compiler. Throws StError for a program that does not
 *  check, and TypedUnsupported for a construct the engine does not run. */
export function compile(source: string): CompiledProgram {
  const backend = controllerCompiler()
  if (!backend) throw Error('PLC compiler is not ready')
  const program = cachedBuildFailure(backend, source) ? undefined : backend.compileProgram(source)
  if (!program) {
    recordBuildFailure(backend, source)
    const issue = sourceIssues(source)?.[0] ?? backend.issues(source)?.[0]
    if (issue?.unsupported) throw new TypedUnsupported(issue.unsupported)
    if (issue) throw new StError(issue.message, issue.pos, issue.length)
    throw new TypedUnsupported('this combination of source constructs')
  }
  return program
}

export function compatibleLayout(_current: CompiledProgram, next: CompiledProgram, layout: string): boolean {
  const other = next.stateLayout?.()
  return !!other && layout === other
}
