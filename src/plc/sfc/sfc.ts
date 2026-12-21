// Sequential Function Chart (SFC) model types and Rust-backed fragment checks.
// Parsing, lowering and XML generation live in Rust (engine/plc-compiler and engine/plc-exchange).

import { checkDiagramFragment, checkSfcDurationQuery } from '../diagrams'
import { StError, type SourcePos } from '../types'

export const SFC_QUALIFIERS = ['N', 'S', 'R', 'L', 'D', 'P', 'P0', 'P1', 'SD', 'DS', 'SL'] as const
export type SfcQualifier = typeof SFC_QUALIFIERS[number]

export function isTimedQualifier(q: SfcQualifier): boolean {
  return q === 'L' || q === 'D' || q === 'SD' || q === 'DS' || q === 'SL'
}

const durationHint = 'expected a non-negative TIME literal or TIME variable, such as T#500ms or DwellTime'

export function checkSfcDuration(text: string): void {
  const res = checkSfcDurationQuery(text)
  if (!res.ok) throw new StError(res.message ?? durationHint, res.pos ?? { offset: 0, line: 1, col: 1 })
}

/** Check an imported fragment in isolation so it cannot close its containing action or transition. */
export function checkSfcFragment(text: string, kind: 'action' | 'guard'): void {
  const res = checkDiagramFragment(text, kind)
  if (!res.ok) throw new StError(res.message ?? `invalid SFC ${kind}`, res.pos ?? { offset: 0, line: 1, col: 1 })
}

export interface SfcEndpoint {
  name: string
  start: number
}

export interface SfcAssociation extends SfcEndpoint {
  end: number
  requested: string
  qualifier: SfcQualifier
  duration?: string
  durationPos?: SourcePos
}

interface SourceRange {
  pos: SourcePos
  start: number
  end: number
}

export interface SfcStep extends SourceRange {
  name: string
  nameStart: number
  endStepOffset?: number
  initial: boolean
  actions: string[]
  actionStarts: number[]
  associations: SfcAssociation[]
  active: string
  elapsed: string
}

export interface SfcTransition extends SourceRange {
  sources: SfcEndpoint[]
  destinations: SfcEndpoint[]
  sourceStart: number
  sourceEnd: number
  destinationStart: number
  destinationEnd: number
  from: string
  fromStart: number
  to: string
  toStart: number
  guard: string
  guardStart: number
  evaluated: string
  result: string
}

export interface SfcAction extends SourceRange {
  name: string
  nameStart: number
  body: string
  bodyStart: number
  running: string
}

export interface SfcSection extends SourceRange {
  steps: SfcStep[]
  actions: SfcAction[]
  transitions: SfcTransition[]
  declEnd: number
  pou: string
  whole: boolean
  st: string
  temps: { name: string; type: 'BOOL' | 'TIME' | 'TON' }[]
  propertyRefs: SfcEndpoint[]
}

/** Only names resolved by this chart. A member of a structure and a name in a comment stay put. */
export function stepPropertyRefs(section: SfcSection, source: string): SfcEndpoint[] {
  return section.propertyRefs.filter(r => source.slice(r.start, r.start + r.name.length) === r.name)
}
