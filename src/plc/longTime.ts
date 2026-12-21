// Long durations and calendar values are signed i64 nanoseconds. No absolute timestamp goes
// through a JS number, even while reading a literal or applying a fractional scale factor.
import type { Value } from './types'

export type LongTime = 'LTIME' | 'LDATE' | 'LTOD' | 'LDT'
export function isLongTime(t: string | undefined): t is LongTime {
  return t === 'LTIME' || t === 'LDATE' || t === 'LTOD' || t === 'LDT'
}

export const NS_PER_MS = 1_000_000n
export const NS_PER_DAY = 86_400_000n * NS_PER_MS
const MAX_NS = (1n << 63n) - 1n
const UNITS: Record<string, bigint> = {
  d: NS_PER_DAY, h: 3_600_000n * NS_PER_MS, m: 60_000n * NS_PER_MS, s: 1000n * NS_PER_MS, ms: NS_PER_MS, us: 1000n, ns: 1n,
}

export function longRangeError(t: LongTime, ns: bigint): string | null {
  if (t === 'LTIME') return ns < -MAX_NS - 1n || ns > MAX_NS ? 'duration does not fit in LTIME' : null
  if (t === 'LTOD') return ns >= 0n && ns < NS_PER_DAY ? null : `LTOD ${ns < 0n ? 'before midnight' : 'past midnight'}`
  if (ns < 0n) return `${t} before 1970-01-01`
  if (ns > MAX_NS) return `${t} past 2262-04-11-23:47:16.854775807`
  if (t === 'LDATE' && ns % NS_PER_DAY !== 0n) return 'LDATE must be midnight UTC'
  return null
}

/** A decimal component must represent whole nanoseconds. A day has only 16 factors of two,
 *  so even its longest exact decimal fraction has at most 16 places after trimming zeroes. */
export function parseLongDuration(body: string): bigint | { error: string } {
  let i = /^[+-]/.test(body) ? 1 : 0
  let total = 0n
  if (i === body.length) return { error: 'a duration needs a value and a unit, such as LT#500us' }
  const part = /(\d(?:_?\d)*)(?:\.(\d(?:_?\d)*))?([a-z]+)/iy
  while (i < body.length) {
    part.lastIndex = i
    const m = part.exec(body)
    const unit = m && UNITS[m[3]!.toLowerCase()]
    if (!m || typeof unit !== 'bigint') return { error: 'expected a duration with units d, h, m, s, ms, us or ns' }
    const whole = m[1]!.replace(/_/g, '').replace(/^0+/, '') || '0'
    const frac = (m[2] ?? '').replace(/_/g, '').replace(/0+$/, '')
    if (whole.length > 19) return { error: 'duration does not fit in LTIME' }
    if (frac.length > 16) return { error: 'LTIME needs whole nanoseconds' }
    const numerator = BigInt(whole + frac) * unit
    const divisor = 10n ** BigInt(frac.length)
    if (numerator % divisor !== 0n) return { error: 'LTIME needs whole nanoseconds' }
    total += numerator / divisor
    i = part.lastIndex
    if (body[i] === '_' && ++i === body.length) return { error: 'a duration cannot end in "_"' }
  }
  if (body[0] === '-') total = -total
  const error = longRangeError('LTIME', total)
  return error ? { error } : total
}

export function longDurationText(ns: bigint): string {
  if (!ns) return 'LT#0ns'
  let text = ns < 0n ? 'LT#-' : 'LT#'
  let rest = ns < 0n ? -ns : ns
  for (const [unit, scale] of Object.entries(UNITS)) {
    if (rest >= scale) text += `${rest / scale}${unit}`
    rest %= scale
  }
  return text
}

/** Scale by the numeric operand's round-trip decimal spelling. Keep the duration exact and
 *  truncate fractions of a nanosecond only after the full product or quotient. */
function ratio(v: Value): [bigint, bigint] {
  if (typeof v === 'bigint') return [v, 1n]
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('LTIME needs a finite scale factor')
  if (Number.isInteger(v)) return [BigInt(v), 1n]
  const [digits, exponent] = v.toString().split('e')
  const [whole, fraction = ''] = digits!.split('.')
  const n = BigInt(whole! + fraction)
  const power = Number(exponent ?? '0') - fraction.length
  return power < 0 ? [n, 10n ** BigInt(-power)] : [n * 10n ** BigInt(power), 1n]
}

export function longTimeResult(t: LongTime, op: '+' | '-' | '*' | '/', args: Value[]): bigint {
  if (op === '*' || op === '/') {
    let n = 1n
    let d = 1n
    for (let i = 0; i < args.length; i++) {
      const [a, b] = ratio(args[i]!)
      const divide = op === '/' && i > 0
      n *= divide ? b : a
      d *= divide ? a : b
    }
    if (d === 0n) throw new Error('division by zero')
    return BigInt.asIntN(64, n / d)
  }
  return (args as bigint[]).reduce((a, b) => {
    const ns = op === '+' ? a + b : a - b
    if (t === 'LTIME') return BigInt.asIntN(64, ns)
    const why = longRangeError(t, ns)
    if (why) throw new Error(why)
    return ns
  })
}
