import { describe, expect, it } from 'vitest'
import { FlowFactLog } from './flowFactLog'
import type { FlowFact } from './flowFacts'

const fact = (id: number, over: Partial<FlowFact> = {}): FlowFact => ({ id, kind: 'dropped', t: id, at: [0, 0, 0], message: `fact ${id}`, ...over })

describe('FlowFactLog: the main thread record of a run', () => {
  it('keeps the triggering rule and pause time separate from the event start and last hit', () => {
    const log = new FlowFactLog()
    const hit = fact(1, { kind: 'stalled' })
    log.configure({ kinds: ['stalled'], stallSeconds: 5 })
    log.accept([hit], 0, hit, 6)
    log.configure({ kinds: [], stallSeconds: 3 })
    expect(log.pause).toMatchObject({ time: 6, hit: { t: 1 }, rules: { stallSeconds: 5 } })
    log.clearPause()
    expect(log.pause).toBeUndefined()
    expect(log.lastHit).toEqual(hit)
    expect(log.get(1)).toEqual(hit)
    log.accept([], 0, hit, 7)
    log.clear()
    expect(log.pause).toBeUndefined()
    expect(log.lastHit).toBeUndefined()
  })

  it('filters the shared view while preserving the full log, and ignores take precedence', () => {
    const log = new FlowFactLog()
    const rule = { kind: 'stalled' as const, part: 'lane' }
    log.accept([fact(1, rule), fact(2, { ...rule, part: 'other' }), fact(3)])
    log.configure({ kinds: ['stalled'], repeats: [rule], stallSeconds: 3 })
    log.setIgnored([rule])
    expect(log.activeCount).toBe(1)
    expect(log.shown().map(f => f.id)).toEqual([2, 3])
    expect(log.get(1)).toMatchObject(rule)
    log.showIgnoredEvents(true)
    expect(log.shown()).toBe(log.all())
    log.setIgnored([{ kind: 'stalled' }])
    expect(log.activeCount).toBe(0)
    log.setIgnored()
    expect(log.showIgnored).toBe(false)
    expect(log.activeCount).toBe(2)
    expect(log.shown()).toHaveLength(3)
  })

  it('keeps the latest record per id, so a stall that ended replaces its start', () => {
    const log = new FlowFactLog()
    log.accept([fact(1, { kind: 'stalled', part: 'belt' })])
    log.accept([fact(1, { kind: 'stalled', part: 'belt', duration: 3 }), fact(2)])
    expect(log.size).toBe(2)
    expect(log.get(1)?.duration).toBe(3)
    expect(log.all().map((f) => f.id)).toEqual([1, 2])
  })

  it('notifies once per batch, and never for an empty one', () => {
    const log = new FlowFactLog()
    let calls = 0
    const off = log.subscribe(() => calls++)
    log.accept([fact(1), fact(2), fact(3)])
    expect(calls).toBe(1)
    log.accept([])
    expect(calls).toBe(1)
    off()
    log.accept([fact(4)])
    expect(calls).toBe(1)
  })

  it('hands out the same snapshot until something changes (what a memo keys on)', () => {
    const log = new FlowFactLog()
    log.accept([fact(1)])
    const a = log.all()
    const rev = log.rev()
    expect(log.all()).toBe(a)
    log.accept([fact(2)])
    expect(log.rev()).toBeGreaterThan(rev)
    expect(log.all()).not.toBe(a)
  })

  it('a clear empties it and notifies, a clear of an empty log does neither', () => {
    const log = new FlowFactLog()
    let calls = 0
    log.subscribe(() => calls++)
    log.clear()
    expect(calls).toBe(0)
    log.accept([fact(1)])
    log.clear()
    expect(calls).toBe(2)
    expect(log.all()).toEqual([])
  })
})
