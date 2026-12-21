// Export a checked ST program in the formats a real toolchain ingests.
//
// Two targets:
//   - `iec-text` - a spec-legal IEC 61131-3 source file.
//   - `plcopen-xml` - PLCopen TC6 XML 2.01 interchange format.
//
// Validation runs through the Rust PLC compiler (`sourceImage`/`sourceIssues`) so errors keep
// exact source locations; XML rendering, generic specialization, diagram lowering and portability
// warnings run in the lazy `oip-plc-exchange` Wasm module.

import { sourceImage, sourceIssues } from '../sourceProgram'
import { StError } from '../types'
import { callExchange } from './exchangeHost.js'

export type ExportTarget = 'iec-text' | 'plcopen-xml'

export interface ExportOptions {
  /** name of the generated PROGRAM POU (IEC needs one; our program body is implicit) */
  programName?: string
  projectName?: string
  companyName?: string
  /** ISO-8601 stamp for the XML headers. Injected so a test can assert exact output. */
  timestamp?: string
  /** scan period of the generated TASK, in milliseconds */
  scanMs?: number
}

export interface ExportResult {
  content: string
  /** suggested download name, extension matching the target */
  filename: string
  /**
   * What did not survive the trip, in the user's words. Empty means the program crossed whole.
   */
  warnings: string[]
}

function validatePortable(portable: string): void {
  if (!sourceImage(portable)) {
    const issue = sourceIssues(portable)?.[0]
    if (issue) throw new StError(issue.message, issue.pos, issue.length)
    throw new StError('the PLC engine does not run this combination of source constructs yet', { offset: 0, line: 1, col: 1 })
  }
}

/** The statement body of a POU block: everything after its declarations. */
export function bodyOf(blockText: string, endKeyword?: RegExp | string, headerLength?: number): string {
  const kw = typeof endKeyword === 'string'
    ? endKeyword
    : endKeyword
      ? (endKeyword.source.match(/END_[A-Z_]+/i)?.[0] ?? '')
      : undefined
  const res = callExchange<{ text: string }>(22, blockText, {
    ...(kw !== undefined ? { endKeyword: kw } : {}),
    ...(headerLength !== undefined ? { headerLength } : {}),
  })
  return endKeyword instanceof RegExp ? res.text.replace(endKeyword, '').trim() : res.text
}

/** Expand all LADDER, SFC, and FBD sections in source to equivalent Structured Text. */
export function expandDiagrams(source: string, _sections?: readonly unknown[]): string {
  return callExchange<{ text: string }>(23, source).text
}

/** Portability caveats for every LADDER section in a source string. */
export function ladderExportCaveatsForSource(source: string): string[] {
  return callExchange<{ caveats: string[] }>(24, source).caveats
}

export interface ExportConfigurationSummary {
  name: string
  resources: { name: string; on: string; globalNames: string[] }[]
  tasks: { name: string; periodMs?: number; priority?: number }[]
  programs: { name: string; task?: string; type?: string; retain?: boolean }[]
}

/** Read CONFIGURATION task and program metadata from checked IEC text. */
export function readConfiguration(source: string): ExportConfigurationSummary | null {
  return callExchange<{ configuration: ExportConfigurationSummary | null }>(25, source).configuration
}

/** Emit PLCopen TC6 XML 2.01 for a checked ST program. */
export function toPlcopenXml(source: string, opts: ExportOptions = {}): string {
  const portable = callExchange<{ text: string }>(21, source).text
  validatePortable(portable)
  return callExchange<{ text: string }>(19, portable, { ...opts, alreadyPortable: true }).text
}

/** Export a program for a target. Throws a positioned `StError` if it does not compile. */
export function exportProgram(source: string, target: ExportTarget, opts: ExportOptions = {}): ExportResult {
  const portable = callExchange<{ text: string }>(21, source).text
  validatePortable(portable)
  const res = callExchange<ExportResult>(20, portable, { ...opts, target, alreadyPortable: true })
  return { content: res.content, filename: res.filename, warnings: res.warnings }
}
