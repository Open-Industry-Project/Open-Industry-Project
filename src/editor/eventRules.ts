import { MAX_EVENT_RULES, readIgnoredEvents, sameEvent, type EventMatch } from '../core/flow/eventRules'
import type { EditorStore } from './store/store'

export function editEventRule(store: EditorStore, rule: EventMatch, add: boolean, label: string): boolean {
  const { scene, readOnly, packageEdit } = store.getState()
  if (readOnly || packageEdit) return false
  const rules = scene.ignoredEvents ?? []
  if (rules.some(other => sameEvent(rule, other)) === add) return false
  if (add && (rules.length >= MAX_EVENT_RULES || !readIgnoredEvents([rule]))) return false
  const next = add ? [...rules, rule] : rules.filter(other => !sameEvent(rule, other))
  const after = { ...scene }
  if (next.length) after.ignoredEvents = next
  else delete after.ignoredEvents
  store.commit(label, after)
  return true
}
