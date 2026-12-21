import { sourceImage, sourceIssues } from './sourceProgram'
import type { Diagnostic } from './types'

/** Lex, parse and type-check ST source via the Rust PLC compiler.
 *  Returns diagnostics sorted by source offset, or an empty array when valid. */
export function diagnostics(source: string, limit = 100): Diagnostic[] {
  if (sourceImage(source)) return []
  const list = sourceIssues(source) ?? []
  return Number.isFinite(limit) ? list.slice(0, limit) : list
}
