// LD, SFC, and FBD diagram queries backed by the Rust PLC compiler.
import type { FbdSection } from './fbd/fbd'
import type { LdCoilMode, LdContactMode } from './ladder/ladder'
import type { CatalogEntry } from './ladder/ladderCatalog'
import type { RungPin } from './ladder/ladderRungs'
import { compiler } from './rustCompiler'
import type { SfcSection } from './sfc/sfc'
import { cachedSourceReader } from './sourceCache'
import type { Diagnostic, SourcePos } from './types'

const OP_READ_DIAGRAMS = 10
const OP_CHECK_SFC_DURATION = 11
const OP_CHECK_SFC_FRAGMENT = 12
const OP_OWN_CATALOG = 13
const OP_LADDER_MARKS = 14

export type ParsedLdElement =
  | { type: 'branch'; paths: ParsedLdElement[][] }
  | { type: 'contact'; mode: LdContactMode; operand: string; offset: number; edge?: string }
  | { type: 'coil'; mode: LdCoilMode; operand: string; offset: number }
  | {
      type: 'box'
      head: string
      func: boolean
      offset: number
      pins: RungPin[]
      resolved?: { type: string; input: string | null; output: string; inputs?: readonly string[]; outputs?: readonly string[] }
      result?: string
    }

export interface ParsedLdRung {
  comment: string
  start: number
  end: number
  label?: string
  exit?: { kind: 'jump'; label: string } | { kind: 'return' }
  elements: ParsedLdElement[]
}

export interface ParsedLdSection {
  pou: string
  whole: boolean
  start: number
  end: number
  declEnd: number
  rungs: ParsedLdRung[]
}

export interface ProgramDiagrams {
  readonly ok: boolean
  readonly ladder: readonly ParsedLdSection[]
  readonly sfc: readonly SfcSection[]
  readonly fbd: readonly FbdSection[]
  readonly notes: readonly Diagnostic[]
}

export interface DiagramMarks {
  readonly ladder: readonly { start: number; whole: boolean }[]
  readonly sfc: readonly number[]
  readonly fbd: readonly number[]
}

export interface FragmentCheckResult {
  readonly ok: boolean
  readonly hasSemi?: boolean
  readonly message?: string
  readonly pos?: SourcePos
}

const EMPTY_DIAGRAMS: ProgramDiagrams = Object.freeze({
  ok: false,
  ladder: Object.freeze([]),
  sfc: Object.freeze([]),
  fbd: Object.freeze([]),
  notes: Object.freeze([]),
})

const EMPTY_MARKS: DiagramMarks = Object.freeze({
  ladder: Object.freeze([]),
  sfc: Object.freeze([]),
  fbd: Object.freeze([]),
})

/** All LD, SFC, and FBD sections of a program, cached per source text. */
export const readDiagrams = cachedSourceReader<ProgramDiagrams>((source) => {
  const res = compiler()?.queryJson<ProgramDiagrams>(OP_READ_DIAGRAMS, source)
  return res ? Object.freeze(res) : EMPTY_DIAGRAMS
})

/** Lightweight diagram section markers for the organizer and opening face. */
export const readDiagramMarks = cachedSourceReader<DiagramMarks>((source) => {
  const res = compiler()?.queryJson<DiagramMarks>(OP_LADDER_MARKS, source)
  return res ? Object.freeze(res) : EMPTY_MARKS
})

/** Validate an SFC timed-qualifier duration literal or variable path. */
export function checkSfcDurationQuery(text: string): FragmentCheckResult {
  const res = compiler()?.queryJson<FragmentCheckResult>(OP_CHECK_SFC_DURATION, text)
  return res ?? { ok: false, message: 'PLC compiler unavailable', pos: { offset: 0, line: 1, col: 1 } }
}

/** Validate an isolated SFC guard, SFC action body, or FBD pin value. */
export function checkDiagramFragment(text: string, kind: 'action' | 'guard' | 'fbdPin'): FragmentCheckResult {
  const res = compiler()?.queryJson<FragmentCheckResult>(OP_CHECK_SFC_FRAGMENT, text, { kind })
  return res ?? { ok: false, message: 'PLC compiler unavailable', pos: { offset: 0, line: 1, col: 1 } }
}

/** Program-defined FUNCTION_BLOCK and FUNCTION entries for the diagram box catalog. */
export function ownCatalogEntries(source: string, except: string): CatalogEntry[] {
  return compiler()?.queryJson<CatalogEntry[]>(OP_OWN_CATALOG, source, { except }) ?? []
}
