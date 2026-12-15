import { expect, it } from 'vitest'
import { ConditionMonitor, type ConditionRule } from '../core/flow/conditions'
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
