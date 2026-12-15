export const FLOW_FACT_KINDS = ['inside', 'through', 'dropped', 'lost', 'tipped', 'flicker', 'stalled', 'failed'] as const
export type FlowFactKind = typeof FLOW_FACT_KINDS[number]
export interface EventMatch { kind: FlowFactKind; part?: string; link?: string; anyLink?: boolean }
export interface EventBreakpoint extends EventMatch {
  logOnly?: boolean
  productId?: string
  once?: boolean
  disabled?: boolean
}

export function matchesEvent(rule: EventBreakpoint, fact: EventMatch & { product?: string }): boolean {
  if (rule.disabled || rule.kind !== fact.kind || (rule.productId && rule.productId !== fact.product)) return false
  return rule.anyLink ? !rule.part || rule.part === fact.part : sameEvent(rule, fact)
}

export function sameBreakpoint(a: EventBreakpoint, b: EventBreakpoint): boolean {
  return sameEvent(a, b) && a.productId === b.productId
}

export function sameEvent(a: EventMatch, b: EventMatch): boolean {
  return a.kind === b.kind && a.part === b.part && a.link === b.link && !!a.anyLink === !!b.anyLink
}

// Ignore rules use wildcards. A component breakpoint can cover all its links. Index by immutable rule list
// because a held stall can check the same scope on every physics step.
type Scopes = Map<string | undefined, Set<string | undefined>>
const indexes = new WeakMap<readonly EventMatch[], Map<FlowFactKind, Scopes>>()

export function ignoredEvent(rules: readonly EventMatch[] | undefined, event: EventMatch): boolean {
  if (!rules?.length) return false
  let index = indexes.get(rules)
  if (!index) {
    index = new Map()
    for (const { kind, part, link } of rules) {
      let parts = index.get(kind)
      if (!parts) index.set(kind, parts = new Map())
      let links = parts.get(part)
      if (!links) parts.set(part, links = new Set())
      links.add(link)
    }
    indexes.set(rules, index)
  }
  const parts = index.get(event.kind)
  if (!parts) return false
  if (parts.has(undefined)) return true
  const links = parts.get(event.part)
  return !!links && (links.has(undefined) || links.has(event.link))
}

export const MAX_EVENT_RULES = 4096

export function readIgnoredEvents(raw: unknown, repairs?: string[]): EventMatch[] | undefined {
  if (raw === undefined) return
  const rules: EventMatch[] = []
  const seen = new Set<string>()
  if (Array.isArray(raw)) {
    for (const entry of raw.slice(0, MAX_EVENT_RULES)) {
      if (!entry || typeof entry !== 'object') continue
      const { kind, part, link } = entry
      if (!FLOW_FACT_KINDS.includes(kind)) continue
      if (part !== undefined && (typeof part !== 'string' || !part.trim() || part.length > 512)) continue
      if (link !== undefined && (!part || typeof link !== 'string' || !link.trim() || link.length > 512)) continue
      const key = JSON.stringify([kind, part, link])
      if (seen.has(key)) continue
      seen.add(key)
      rules.push({ kind, ...(part && { part }), ...(link && { link }) })
    }
  }
  if (!Array.isArray(raw) || rules.length !== raw.length) repairs?.push('Removed invalid, duplicate or excess event ignore rules')
  return rules.length ? rules : undefined
}
