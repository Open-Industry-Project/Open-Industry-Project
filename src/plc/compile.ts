// `compile`: a program's text to a program a host can scan.
//
// Every program runs on the typed engine (typed/, scanCodegen.ts; docs/plc-typed-storage.md): its variables in one
// typed arena, its bodies each written as a WebAssembly module. There is no second engine to fall back on. A construct
// the emitter cannot write refuses the program (TypedUnsupported, which names the construct), and the caller reports
// that as it reports any other compile error.
//
// The walker (walker.ts) is the reference the typed engine is tested against. It is not imported here: a test, a
// benchmark or the ?plcengine=walker switch loads it and hands this module its builder (`buildProgramsWith`).

import { parseAndCheck } from './checker'
import type { CheckedProgram } from './program'
import { checkRange, coercerFor, fits, FITS_REPORTS, placeMaxLen } from './pou'
import type { GenInternals } from './scanCodegen'
import { compileTyped } from './typed/compile'
import type { CompiledProgram } from './types'

/** The store rules a WebAssembly body is handed (pou.ts): the ones the walker uses, so the engines agree. */
let genInternals: GenInternals | null = null
function internals(): GenInternals {
  return (genInternals ??= { fits, fitsReports: FITS_REPORTS, checkRange, coercerFor, placeMaxLen })
}

/** What builds a checked program in place of the typed engine; null for the typed engine. */
let builder: ((checked: CheckedProgram) => CompiledProgram) | null = null
/** Build the programs compiled from now on with `build`, or on the typed engine again (null). Only walker.ts's
 *  `setScanEngine` calls this. */
export function buildProgramsWith(build: ((checked: CheckedProgram) => CompiledProgram) | null): void {
  builder = build
}

/** Check `source` and build it. Throws StError for a program that does not check, and TypedUnsupported for a
 *  construct the engine does not run. */
export function compile(source: string): CompiledProgram {
  const checked = parseAndCheck(source)
  if (builder) return builder(checked)
  return compileTyped(checked.ast, checked.fbDefs, checked.funcDefs, checked.structDefs, checked.enumDefs, internals())
}
