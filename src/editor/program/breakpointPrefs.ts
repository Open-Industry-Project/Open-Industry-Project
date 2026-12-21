import { FLOW_FACT_KINDS } from '../../core/flow/eventRules'
import { zoneKey } from '../../core/flow/flowFacts'
import type { FlowFactLog, SessionBreakpoints } from '../../core/flow/flowFactLog'
import type { ConditionRule, Predicate } from '../../core/flow/conditions'

const prefix = 'oip-web/breakpoints/1/'

function predicate(p: Predicate, depth = 0): boolean {
  if (!p || depth > 256) return false
  if (p.op === 'key') return typeof p.key === 'string'
  if (p.op === 'literal') return ['boolean', 'number', 'string'].includes(typeof p.value)
  if (p.op === 'NOT') return predicate(p.arg, depth + 1)
  return ['AND', 'OR', 'XOR', '=', '<>', '<', '>', '<=', '>='].includes(p.op)
    && predicate(p.left, depth + 1) && predicate(p.right, depth + 1)
}

function condition(r: ConditionRule): boolean {
  if (!r || typeof r.id !== 'string' || !Number.isFinite(r.hold) || r.hold < 0 || !r.test) return false
  if (r.name !== undefined && typeof r.name !== 'string') return false
  const test = r.test
  if (test.type === 'time') return Number.isFinite(test.seconds) && test.seconds >= 0
  if (test.type !== 'expression') return ['change', 'rise', 'fall'].includes(test.type) && typeof test.key === 'string'
  const c = test.comparison
  return typeof test.source === 'string' && predicate(test.predicate) && (!c ||
    (['AND', 'OR'].includes(c.join) && Array.isArray(c.rows) && c.rows.length > 0 &&
      c.rows.every(row => typeof row.key === 'string' && typeof row.value === 'string'
        && ['=', '<>', '<', '>', '<=', '>=', 'range'].includes(row.op) && (row.upper === undefined || typeof row.upper === 'string'))))
}

export function readBreakpoints(raw: string | null): SessionBreakpoints {
  const empty = { kinds: [], stallSeconds: 3 }
  if (!raw) return empty
  try {
    const b = JSON.parse(raw) as SessionBreakpoints
    if (!Array.isArray(b.kinds) || !Number.isFinite(b.stallSeconds) || b.stallSeconds < 0) return empty
    return {
      kinds: b.kinds.filter(k => FLOW_FACT_KINDS.includes(k)), stallSeconds: b.stallSeconds, suspended: !!b.suspended,
      conditions: b.conditions?.filter(condition),
      zones: b.zones?.filter(z => typeof z.part === 'string' && typeof z.link === 'string'
        && (z.name === undefined || typeof z.name === 'string') && (z.cargo === undefined || Number.isSafeInteger(z.cargo))),
      repeats: b.repeats?.filter(r => FLOW_FACT_KINDS.includes(r.kind) && (r.part === undefined || typeof r.part === 'string')
        && (r.link === undefined || typeof r.link === 'string') && (r.productId === undefined || typeof r.productId === 'string')),
    }
  } catch {
    return empty
  }
}

// Only personal settings cross visits. Agent watches and the run log belong to the session.
export function rememberBreakpoints(project: string, log: FlowFactLog, apply: (rules: SessionBreakpoints) => void) {
  const key = prefix + project
  let saved: string | null = null
  try { saved = localStorage.getItem(key) } catch { /* Storage can be disabled. */ }
  apply(readBreakpoints(saved))
  let previous = log.breakpoints
  return log.subscribe(() => {
    const b = log.breakpoints
    if (previous === b) return
    previous = b
    const { stallSeconds, suspended, repeats } = b
    const conditions = b.conditions?.filter(r => !b.setByAgent?.includes(r.id))
    const zones = b.zones?.filter(z => !b.setByAgent?.includes(zoneKey(z)))
    const kinds = b.kinds.filter(k => !b.setByAgent?.includes(k))
    if (b.setByAgent && !kinds.length && !conditions?.length && !repeats?.length && !zones?.length) return
    try {
      if (kinds.length || conditions?.length || repeats?.length || zones?.length) {
        localStorage.setItem(key, JSON.stringify({ kinds, stallSeconds, suspended, conditions, repeats, zones }))
      } else localStorage.removeItem(key)
    } catch { /* Keep the current session usable if storage is full. */ }
  })
}
