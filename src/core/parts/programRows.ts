// --- the rows of a param declared a ParamSpec.program: each row's first number is its program, counted from 1 ---
//
// The number a row starts with is the number the PLC sends to run that program (a robot's command tag), so a table
// reads the way the program calls it. 0 is no program, and a row that starts with it is refused where a table is
// written. Tables stored before programs counted from 1 are shifted up once on load (partUpgrade.ts, project.ts).

/** Why a program table's rows do not name their programs from 1, or null when they all do. */
export function programRowsProblem(rows: unknown): string | null {
  if (!Array.isArray(rows)) return null
  for (let i = 0; i < rows.length; i++) {
    const r: unknown = rows[i]
    if (!Array.isArray(r)) continue
    const p: unknown = r[0]
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 1) {
      return `row ${i + 1} starts with ${String(p)}: a row's first number is its program, counted from 1 (the number the PLC sends to run it)`
    }
  }
  return null
}

/** Does any row name program 0, as a table counted from 0 did? */
export function programRowsFromZero(rows: unknown): boolean {
  return Array.isArray(rows) && rows.some((r) => Array.isArray(r) && r[0] === 0)
}

/** A table counted from 0, counted from 1: every row's program one higher. */
export function programRowsFromOne(rows: readonly (readonly number[])[]): number[][] {
  return rows.map((r) => (r.length > 0 && typeof r[0] === 'number' ? [r[0] + 1, ...r.slice(1)] : [...r]))
}

/** How many programs a table holds: up to the highest program a row names, or as many as have names. */
export function programCountOf(rows: readonly (readonly number[])[], names: number): number {
  return rows.reduce((n, r) => Math.max(n, Number.isInteger(r[0]) ? r[0]! : 0), names)
}
