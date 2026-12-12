// An IEC 61131-3 TIME literal's body read into milliseconds, for the ST lexer and for project tests.

/** Milliseconds per duration unit: IEC 2nd edition's, the ones MATIEC (and so OpenPLC) reads. */
const DURATION_UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1 }
/** IEC 3rd edition's finer units, for LTIME: refused, but read, so the error can offer the same value in ms. */
const LTIME_UNIT_MS: Readonly<Record<string, number>> = { us: 0.001, ns: 0.000_001 }
/** An IEC integer, underscores allowed between digits (`1_000`), with an optional fraction. */
const DURATION_NUMBER = /^\d(?:_?\d)*(?:\.\d(?:_?\d)*)?/

/**
 * Parse a duration literal body (after `T#`) into milliseconds, e.g. `1m30s` -> 90000, `-1s_500ms` -> -1500.
 * Milliseconds because that is TIME's representation everywhere it has to travel to.
 *
 * The whole body is read or the literal is refused, with the reason. Summing the pieces a regex
 * recognises and skipping the rest would count an unknown unit as nothing: `T#500us` would be 0 ms,
 * `T#1s500us` 1 s, `T#1d` 0 and `T#1_000ms` 0. A timer set that way fires at once, with no error.
 */
export function parseDuration(body: string): number | { error: string } {
  let i = 0
  let sign = 1
  if (body[0] === '-' || body[0] === '+') {
    if (body[0] === '-') sign = -1
    i++
  }
  if (i >= body.length) return { error: 'a duration needs a value and a unit, such as T#500ms' }
  let total = 0
  let fine = false // written in us or ns
  while (i < body.length) {
    const num = DURATION_NUMBER.exec(body.slice(i))?.[0]
    if (num === undefined) return { error: `expected a number where "${body.slice(i)}" is` }
    i += num.length
    const unit = /^[A-Za-z]+/.exec(body.slice(i))?.[0]
    if (unit === undefined) return { error: `${num} needs a unit: d, h, m, s or ms` }
    i += unit.length
    const u = unit.toLowerCase()
    const scale = DURATION_UNIT_MS[u] ?? LTIME_UNIT_MS[u]
    if (scale === undefined) return { error: `${unit} is not a duration unit: use d, h, m, s or ms` }
    if (u in LTIME_UNIT_MS) fine = true
    total += Number(num.replace(/_/g, '')) * scale
    // an underscore may separate two parts (T#1s_500ms), but not end the literal
    if (body[i] === '_') {
      i++
      if (i >= body.length) return { error: 'a duration cannot end in "_"' }
    }
  }
  if (fine) {
    // us and ns are IEC 3rd edition, for LTIME. MATIEC and OpenPLC refuse them, and an exported literal is
    // written as it was typed, so taking them here would pass a program its PLC then rejects
    const ms = `${sign < 0 ? '-' : ''}${Number(total.toFixed(6))}ms`
    return { error: `microseconds (us) and nanoseconds (ns) are LTIME units, which TIME here does not take: write T#${ms} instead` }
  }
  return sign * total
}

/** A TIME literal written whole (`T#5s`, `TIME#1m30s`, any case) in milliseconds; null when `v` is not one. */
export function timeLiteralMs(v: unknown): number | { error: string } | null {
  if (typeof v !== 'string') return null
  const m = /^(?:T|TIME)#(.*)$/i.exec(v)
  return m ? parseDuration(m[1]!) : null
}
