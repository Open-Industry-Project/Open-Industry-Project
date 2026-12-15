import { afterEach, expect, it, vi } from 'vitest'
import { FlowFactLog } from '../../core/flow/flowFactLog'
import { readBreakpoints, rememberBreakpoints } from './breakpointPrefs'

afterEach(() => vi.unstubAllGlobals())

it('keeps local rules by document without restoring hits or agent settings', () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  function open(project: string) {
    const log = new FlowFactLog()
    rememberBreakpoints(project, log, rules => log.configure(rules))
    return log
  }
  const log = open('doc:a')
  const rule = { id: 'clock', test: { type: 'time' as const, seconds: 2 }, hold: 0, once: true }
  log.configure({ kinds: ['dropped'], conditions: [rule], stallSeconds: 3, zones: [
    { part: 'sink', link: 'mouth' }, { part: 'sink', link: 'mouth', exit: true },
  ] })
  log.accept([], 0, { kind: 'condition', rule, t: 2 }, 2)
  expect(log.hitCount('clock')).toBe(1)
  expect(open('doc:b').activeCount).toBe(0)
  log.configure({ kinds: [], stallSeconds: 3, variable: 'AgentTag', setByAgent: ['variable'] })
  const restored = open('doc:a')
  expect(restored.activeCount).toBe(3)
  expect(restored.breakpoints.conditions?.[0]?.disabled).toBe(true)
  expect(restored.breakpoints.variable).toBeUndefined()
  expect(restored.hitCount('clock')).toBe(0)
  expect(restored.markers).toEqual([])
  restored.configure({ ...restored.breakpoints, suspended: true })
  expect(open('doc:a').activeCount).toBe(0)
  restored.configure({ kinds: [], stallSeconds: 3 })
  expect(open('doc:a').breakpoints.zones).toBeUndefined()
})

it('refuses malformed stored conditions', () => {
  expect(readBreakpoints('{').kinds).toEqual([])
  const bad = { id: 'a', hold: 0, test: { type: 'expression', source: 'a', predicate: { op: 'AND' } } }
  expect(readBreakpoints(JSON.stringify({ kinds: [], stallSeconds: 3, conditions: [bad] })).conditions).toEqual([])
})
