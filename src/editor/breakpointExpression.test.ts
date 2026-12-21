import { expect, it } from 'vitest'
import { ConditionMonitor, type ConditionHit, type ConditionRule } from '../core/flow/conditions'
import { FlowFactLog } from '../core/flow/flowFactLog'
import { breakpointExpression } from './breakpointExpression'

it('reads a bit addressed by a Watch row', () => {
  const m = new ConditionMonitor()
  m.configure([{ id: 'bit', hold: 0, test: { type: 'rise', key: 'Status.3' } }])
  expect(m.step(0, { Status: 1 })).toBeUndefined()
  expect(m.step(1, { Status: 9 })).toMatchObject({ before: false, after: true })
})

function expression(source: string): ConditionRule {
  const predicate = breakpointExpression(source)
  if (!predicate) throw new Error(source)
  return { id: source, test: { type: 'expression', source, predicate }, hold: 0 }
}

it('keeps exact text and signed zero for change hits across rule edits', () => {
  const monitor = new ConditionMonitor()
  const rule: ConditionRule = { id: 'change', hold: 0, test: { type: 'change', key: 'Code' } }
  monitor.configure([rule])
  const code = 'unit\0箱📦'
  monitor.step(0, { Code: code })
  monitor.configure([expression('Motor AND Fault'), { ...rule, name: 'Renamed' }])
  expect(monitor.step(1, { Code: -0 })).toMatchObject({ before: code, after: -0 })
  expect(monitor.step(2, { Code: 0 })).toMatchObject({ before: -0, after: 0 })
  monitor.resetEdges()
  expect(monitor.step(3, { Code: code })).toBeUndefined()
})

it('reads exact keys, handles missing values and refuses actions', () => {
  const m = new ConditionMonitor()
  m.configure([expression("Motor.Run AND NOT Fault AND Count >= -2 AND Mode = 'auto'")])
  const values = { 'Motor.Run': true, Count: -1, Mode: 'auto' }
  expect(m.step(0, values)).toBeUndefined()
  expect(m.step(1, { ...values, Fault: false })).toMatchObject({ t: 1 })
  for (const bad of ['Count := 1', 'Start()', 'X; Y', 'foo + 2', 'NOT (', 'X AND']) {
    expect(breakpointExpression(bad)).toBeUndefined()
  }
})

it('takes a fresh baseline when the running controller changes', () => {
  const monitor = new ConditionMonitor()
  monitor.configure([{ id: 'watch', hold: 0, test: { type: 'change', key: 'Count' } }])
  expect(monitor.step(0, { Count: 12 })).toBeUndefined()
  monitor.resetEdges()
  expect(monitor.step(1, { Count: 0 })).toBeUndefined()
  expect(monitor.step(2, { Count: 1 })).toMatchObject({ before: 0, after: 1 })
})

it('resets interrupted holds and only fires once per continuous interval', () => {
  const m = new ConditionMonitor()
  const rule = { ...expression('Count >= 3 OR Done'), hold: 2 }
  m.configure([rule])
  const high = { Count: 4, Done: false }
  const low = { Count: 0, Done: false }
  expect(m.step(0, high)).toBeUndefined()
  expect(m.step(1, low)).toBeUndefined()
  expect(m.step(2, high)).toBeUndefined()
  m.configure([rule, expression('Fault')])
  expect(m.step(3, high)).toBeUndefined()
  expect(m.step(4, high)).toMatchObject({ t: 2 })
  expect(m.step(5, high)).toBeUndefined()
  m.step(6, low)
  m.step(7, high)
  expect(m.step(9, high)).toMatchObject({ t: 7 })
})

it('detects changes and boolean edges only between consecutive known samples', () => {
  for (const type of ['change', 'rise', 'fall'] as const) {
    const m = new ConditionMonitor()
    m.configure([{ id: type, test: { type, key: 'X' }, hold: 0 }])
    const before = type === 'fall'
    expect(m.step(0, { X: !before })).toBeUndefined()
    m.step(1, {})
    expect(m.step(2, { X: before })).toBeUndefined()
    expect(m.step(3, { X: !before })).toMatchObject({ before, after: !before })
    if (type !== 'change') expect(m.step(4, { X: before })).toBeUndefined()
  }
})

it('keeps same-step logpoints alongside a pause and counts every change in a frame', () => {
  const m = new ConditionMonitor()
  const log = new FlowFactLog()
  const rules: ConditionRule[] = [
    { id: 'count', hold: 0, logOnly: true, test: { type: 'change', key: 'Count' } },
    { id: 'pause', hold: 0, test: { type: 'time', seconds: 2 } },
    { id: 'clock', hold: 0, once: true, logOnly: true, test: { type: 'time', seconds: 2 } },
  ]
  log.configure({ kinds: [], stallSeconds: 3, conditions: rules })
  m.configure(rules)
  const logged: { hit: ConditionHit; time: number }[] = []
  const step = (time: number) => m.step(time, { Count: time }, hit => logged.push({ hit, time }))
  expect(step(0)).toBeUndefined()
  expect(step(1)).toBeUndefined()
  const pause = step(2)
  log.accept([], 0, pause, 2, logged)
  expect(log.markers.map(m => [m.time, m.logOnly])).toEqual([[1, true], [2, true], [2, true], [2, false]])
  expect(log.pause?.hit).toBe(pause)
  expect(log.lastHit).toBe(pause)
  expect(log.hitCount('count')).toBe(2)
  expect(log.hitCount('clock')).toBe(1)
  expect(log.activeCount).toBe(2)
})

it('a one-shot clock needs no watch and can be rearmed', () => {
  const m = new ConditionMonitor()
  const log = new FlowFactLog()
  const rule: ConditionRule = { id: 'clock', hold: 0, once: true, test: { type: 'time', seconds: 4 } }
  const config = { kinds: [], stallSeconds: 3, conditions: [rule] }
  log.configure(config)
  m.configure(log.activeBreakpoints.conditions)
  expect(m.needsWatch).toBe(false)
  expect(m.step(3.99)).toBeUndefined()
  log.accept([], 0, m.step(4), 4)
  expect(log.activeCount).toBe(0)
  expect(log.pause?.hit).toMatchObject({ t: 4 })
  expect(m.step(5)).toBeUndefined()
  log.configure(config)
  m.configure(log.activeBreakpoints.conditions)
  expect(m.step(6)).toMatchObject({ t: 6 })
})
