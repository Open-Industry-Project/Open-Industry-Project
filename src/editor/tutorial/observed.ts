// What a tutorial condition reads that the store does not hold: the Problems panel's last report and the results of
// the project's tests. The panel and the tests dialog note them here as they show them, so a condition passes on
// what the person saw.

import type { PartInstance } from '../../core/types'

interface TestNote {
  seq: number
  /** a test's name, or null for a whole run that finished */
  name: string | null
  ok: boolean
  /** for a failure: the check that failed, as the tests dialog words it */
  why?: string
}

const MAX_NOTES = 400
let seq = 0
let notes: TestNote[] = []

function note(name: string | null, ok: boolean, why?: string): void {
  seq += 1
  notes.push({ seq, name, ok, ...(!ok && why !== undefined && why !== '' ? { why } : {}) })
  if (notes.length > MAX_NOTES) notes = notes.slice(-MAX_NOTES / 2)
}

/** one of the project's tests finished; `why` is the first check of it that failed */
export function noteTestRun(name: string, ok: boolean, why?: string): void {
  note(name, ok, why)
}

/** a run of all the project's tests finished; `ok` when none failed, `why` the first failure of the run */
export function noteTestsFinished(ok: boolean, why?: string): void {
  note(null, ok, why)
}

/** where the notes stand now: a condition asks for what came after this */
export function testMark(): number {
  return seq
}

/** Did the test `name` pass after `mark`? With no name: did a whole run finish after `mark` with none failing? */
export function testPassedSince(mark: number, name?: string): boolean {
  return notes.some((n) => n.seq > mark && n.ok && n.name === (name ?? null))
}

/** Did the last run of the test `name` after `mark` fail? With no name: the last whole run. */
export function testFailedLast(mark: number, name?: string): boolean {
  for (let i = notes.length - 1; i >= 0; i--) {
    const n = notes[i]!
    if (n.seq <= mark) break
    if (n.name === (name ?? null)) return !n.ok
  }
  return false
}

/** The check that failed in the run {@link testFailedLast} speaks of, or null when it passed or none was noted. */
export function testFailedWhy(mark: number, name?: string): string | null {
  for (let i = notes.length - 1; i >= 0; i--) {
    const n = notes[i]!
    if (n.seq <= mark) break
    if (n.name === (name ?? null)) return n.ok ? null : (n.why ?? null)
  }
  return null
}

let problems: { parts: readonly PartInstance[]; program: string; count: number } | null = null

/** the Problems panel worked out a report for these parts and this program */
export function noteProblems(parts: readonly PartInstance[], program: string, errors: number, warnings: number): void {
  problems = { parts, program, count: errors + warnings }
}

/** Does the Problems panel's last report say these parts and this program have no errors and no warnings? A report
 *  for earlier parts or an earlier program text does not count. */
export function problemsClearFor(parts: readonly PartInstance[], program: string): boolean {
  return problems !== null && problems.parts === parts && problems.program === program && problems.count === 0
}

/** for a spec: forget everything noted */
export function resetObserved(): void {
  seq = 0
  notes = []
  problems = null
}
