import { TravelArena } from './travelCount'
import { describe, expect, it } from 'vitest'
import { PartTags } from './embeddedBehavior'
import type { BehaviorInput, BehaviorOutput } from './embeddedBehavior'
import { JointCommands } from './jointCommands'
import { COUNT_TRAVEL, PartSchedule } from './partSchedule'
import { PartSignals } from './partSignals'
import { PartClock, SleepState } from './partSleep'
import { reactionRuntime } from '../core/signalModule'
import { behaviorRecord, type BehaviorRecord } from './worldTypes'

it('reconsiders later dispatch rows when a script changes cargo mid-batch', () => {
  const schedule = new PartSchedule()
  const code = Int32Array.from({ length: 600 }, (_, i) => i % 2 ? -i : i)
  schedule.bind(code)
  schedule.begin(code.length, true, {}, undefined, undefined, 0, [])
  schedule.select(5, false)
  schedule.select(12, true, true)
  for (let i = 0; i < code.length; ++i) {
    expect(schedule.nextWork(i)).toBe(i)
    expect(schedule.instruction).toBe(i === 12 ? COUNT_TRAVEL : code[i])
    if (i === 2) schedule.select(5, true)
  }
  expect(schedule.nextWork(code.length)).toBeGreaterThanOrEqual(code.length)
  schedule.bind(Int32Array.of(-8))
  expect(schedule.nextWork(0)).toBe(0)
  expect(schedule.instruction).toBe(-8)
  expect(schedule.nextWork(1)).toBeGreaterThanOrEqual(1)
})

const readers = reactionRuntime()

it('samples rewritten rig feedback by name and channel, including a removed field', () => {
  const sleep = new SleepState(new PartTags(), readers)
  const input: BehaviorInput = { tags: {}, joints: { a: 2, b: 1 }, grips: { a: true }, gripWidths: { a: 0.5 } }
  sleep.note(input, true, false, false)
  input.joints = { b: 1, a: 2 }
  expect(sleep.waits(input, false)).toBe(true)
  input.gripWidths!.a = 0.25
  expect(sleep.waits(input, false)).toBe(false)
  sleep.note(input, true, false, false)
  delete input.joints.b
  expect(sleep.waits(input, false)).toBe(false)
  sleep.note(input, true, false, false)
  input.grips!.a = false
  expect(sleep.waits(input, false)).toBe(false)
  sleep.note(input, true, false, false)
  input.joints.a = 0
  expect(sleep.waits(input, false)).toBe(false)
})

it('compares beam samples and mark identities after a compiled device accepts new readings', () => {
  const sleep = new SleepState(new PartTags(), readers)
  const marks = { kind: 7 }
  const input: BehaviorInput = { tags: {}, beams: { eye: { hit: true, distance: 2, color: [1, 0, 0], marks } } }
  sleep.note(input, true, false, false)
  const beam = { ...input.beams!.eye!, distance: 3 }
  sleep.refreshBeams({ eye: beam })
  expect(sleep.waits({ ...input, beams: { eye: { ...beam } } }, false)).toBe(true)
  expect(sleep.waits({ ...input, beams: { eye: { ...beam, marks: { ...marks } } } }, false)).toBe(false)
  sleep.note(input, true, false, false)
  expect(sleep.waits({ ...input, beams: { eye: beam } }, false)).toBe(false)
  sleep.note(input, true, false, false)
  expect(sleep.waits({ ...input, beams: {} }, false)).toBe(false)
})

it('reuses a detached slot without inheriting an earlier call or its readings', () => {
  const first = new SleepState(new PartTags(), readers)
  const input = { tags: {}, zones: { bay: 3 } }
  first.note(input, true, true, true)
  const slot = first.slot
  first.release()
  const second = new SleepState(new PartTags(), readers)
  expect(second.slot).toBe(slot)
  expect(second.waits(input, false)).toBe(false)
  second.note({ tags: {} }, true, false, false)
  expect(second.waits({ tags: {}, joints: {} }, false)).toBe(true)
  expect(first.waits(input, false)).toBe(false)
})

function reader(key: string, readsSpeeds = false) {
  const b = behaviorRecord(1, [0, 0, 0], [1, 0, 0], null)
  const tags = new PartTags()
  tags.track(key)
  b.sleep = new SleepState(tags, readers)
  b.sleep.note({}, true, readsSpeeds, false)
  return b
}

it('wakes only due clocks when a batch shrinks and the Wasm memory grows', () => {
  const s = new PartSchedule()
  s.begin(65, true, {}, undefined, undefined, 0, [])
  const parts = Array.from({ length: 65 }, (_, i) => {
    const part = reader('Run')
    s.trackClock(part, new PartClock(0, 0, i < 64 ? 1 : 2))
    s.park(part, i)
    return part
  })
  s.advanceClocks(1)
  for (let i = 0; i < 64; i++) {
    expect(s.next(i)).toBe(i)
    const part = parts[i]!
    part.sleep!.clock!.deadline = Infinity
    part.sleep!.note({}, true, false, false)
    s.park(part, i)
  }
  expect(s.next(0)).toBeGreaterThanOrEqual(65)
  s.advanceClocks(1)
  expect(s.next(0)).toBe(64)
  s.driveWords(1 << 20)
  parts[0]!.sleep!.clock!.deadline = 3
  s.advanceClocks(1)
  expect(s.next(0)).toBe(0)
  expect(s.next(1)).toBe(64)
  for (const part of parts) s.releaseClock(part)
})

it('visits only changed readers in attach order across word boundaries', () => {
  const s = new PartSchedule()
  const n = 96
  const begin = (tags: Record<string, boolean>) => s.begin(n, true, tags, undefined, undefined, 0, [])
  begin({})
  for (let i = 0; i < n; i++) s.park(reader(i === 31 || i === 95 ? 'B' : i === 32 ? 'A' : 'C'), i)
  begin({ Other: true })
  expect(s.next(0)).toBeGreaterThanOrEqual(n)
  begin({ A: true, B: true })
  expect(s.next(0)).toBe(31)
  expect(s.next(32)).toBe(32)
  expect(s.next(33)).toBe(95)
  expect(s.next(96)).toBeGreaterThanOrEqual(n)
  s.reset()
  for (let i = 0; i < n; i++) expect(s.next(i)).toBe(i)
})

it('wakes speed readers separately and resets on sensing or ownership changes', () => {
  const s = new PartSchedule()
  const speed = reader('Run', true)
  const plain = reader('Run')
  const tags = {}
  s.begin(2, true, tags, undefined, undefined, 1, [])
  s.park(plain, 0)
  s.park(speed, 1)
  const speeds = { belt: 1 }
  s.begin(2, true, tags, undefined, speeds, 1, [])
  expect(s.next(0)).toBe(1)
  s.begin(2, true, tags, undefined, speeds, 2, [])
  expect(s.next(0)).toBe(0)
  s.park(plain, 0)
  s.begin(2, true, tags, { Run: true }, speeds, 2, [])
  expect(s.next(0)).toBe(0)
})

it('subscribes by declared slot and invalidates missing bindings on dynamic layout changes', () => {
  const signals = new PartSignals()
  signals.declare(['B', 'A'])
  const schedule = new PartSchedule(signals)
  const begin = (tags: Record<string, boolean>) => {
    signals.latch(tags)
    schedule.begin(3, true, tags, undefined, undefined, 0, [])
  }
  begin({ A: false, B: false })
  const parts = ['A', 'B', 'Dynamic'].map(key => reader(key))
  parts.forEach((part, i) => schedule.park(part, i))
  begin({ A: true, B: false })
  expect(schedule.next(0)).toBe(0)
  expect(schedule.next(1)).toBeGreaterThanOrEqual(3)
  begin({ A: true, B: false, Dynamic: true })
  expect(schedule.next(2)).toBe(2)
  schedule.park(parts[2]!, 2)
  begin({ A: true, B: false })
  expect(schedule.next(2)).toBe(2)
})

it('dispatches an encoder in place of a waiting script until a watched input changes', () => {
  const counters = new TravelArena()
  const s = new PartSchedule(undefined, counters)
  const belt = reader('Run')
  belt.counter = counters.allocate()
  counters.command(belt.counter, { speed: 1, pitch: 1, encoderKey: 'D', pulseKey: '' }, 0.1, {})
  s.begin(33, true, { Run: true }, undefined, undefined, 0, [])
  s.park(belt, 32)
  s.begin(33, true, { Run: true }, undefined, undefined, 0, [])
  expect(s.next(32)).toBe(32)
  expect(s.counterOnly(32)).toBe(true)
  s.begin(33, true, { Run: false }, undefined, undefined, 0, [])
  expect(s.counterOnly(32)).toBe(false)
  counters.stop(belt.counter)
  s.park(belt, 32)
  expect(s.next(32)).toBeGreaterThan(32)
})

it('wakes a high fanout slot once per reader and removes stale subscriptions before row reuse', () => {
  const n = 4096
  const signals = new PartSignals()
  signals.declare(['Run', 'Stop', 'New'])
  const schedule = new PartSchedule(signals)
  const begin = (Run: boolean, Stop: boolean, New: boolean) => {
    const tags = { Run, Stop, New }
    signals.latch(tags)
    schedule.begin(n, true, tags, undefined, undefined, 0, [])
  }
  begin(false, false, false)
  const numbers = signals.image.slotNumbers
  const first = reader('Run')
  schedule.park(first, 0)
  begin(true, false, false)
  expect(schedule.next(0)).toBe(0)
  for (let i = n - 1; i >= 0; i--) {
    const part = reader('Run')
    part.sleep!.tags!.track('Stop')
    part.sleep!.tags!.track('Run')
    schedule.park(part, i)
  }
  begin(false, false, false)
  for (let i = 0; i < n; i++) {
    if (schedule.next(i) !== i) throw Error('Reader missed at row ' + i)
    schedule.park(reader('New'), i)
  }
  begin(false, true, false)
  expect(schedule.next(0)).toBeGreaterThanOrEqual(n)
  begin(false, true, true)
  expect(schedule.next(n - 1)).toBe(n - 1)
  expect(numbers).toBe(signals.image.slotNumbers)
  expect([...numbers!]).toEqual([0, 1, 1])
})

describe('JointCommands', () => {
  it('reuses held poses and preserves prior snapshots across changes, omissions and overflow', () => {
    const commands = new JointCommands(2)
    const empty = Object.freeze({})
    function pose(...writes: [string, number][]) {
      commands.begin()
      for (const [name, value] of writes) commands.write(name, value)
      return commands.finish(empty)
    }
    const initial = pose(['x', 1], ['y', 0])
    expect(Object.isFrozen(initial)).toBe(true)
    expect(pose(['x', 1], ['y', 0])).toBe(initial)
    expect(pose(['x', 1])).toEqual({ x: 1 })
    expect(pose()).toBe(empty)
    expect(pose(['y', -0], ['x', 1])).toEqual({ y: -0, x: 1 })
    expect(pose(['x', 1], ['x', 2], ['z', 3])).toEqual({ x: 2, z: 3 })
    expect(pose(['x', 1], ['x', 2])).toEqual({ x: 2 })
    expect(initial).toEqual({ x: 1, y: 0 })
  })
})

describe('command batch', () => {
  function fixture(id: string, index: number) {
    const out: BehaviorOutput = {
      tags: {}, joints: {}, grips: {}, lamps: {}, values: {}, displays: {}, subPoses: {}, spawns: [], despawns: [],
    }
    const b: BehaviorRecord = {
      handle: index, partId: id, key: null, rigIndex: index,
      pos: [3, 2, 4], fwd: [1, 0, -0], ...out,
    }
    return { b, out }
  }

  it('preserves queued references across Wasm growth and publishes only the changed fields in order', () => {
    const schedule = new PartSchedule()
    const { commands } = schedule
    const calls: string[] = []
    const bus = { noteCommands(id: string, lamps = true) { calls.push(id + (lamps ? '+' : '')) } }
    const rigs = { wake(i: number) { calls.push('wake' + i) } }
    const a = fixture('lamp', 1), b = fixture('grip', 2), c = fixture('cart', 3)
    const old = c.b.pos
    commands.record(a.b, { ...a.out, lamps: { lit: true } })
    commands.drive(fixture('belt', 4).b)
    schedule.driveWords(100_000)
    commands.record(b.b, { ...b.out, grips: { jaw: true } })
    commands.record(c.b, { ...c.out, drive: { forward: 2, turn: Math.PI } })
    expect(c.b.pos).toBe(old)
    commands.publish(bus, rigs, 0, 0.5)
    commands.clear()
    expect(calls).toEqual(['lamp+', 'belt+', 'wake2', 'wake3', 'cart'])
    expect(a.b.lamps).toEqual({ lit: true })
    expect(b.b.gripsOn).toBe(true)
    expect(c.b.pos).toEqual([3, 2, 3])
    expect(old).toEqual([3, 2, 4])
    expect(c.b.fwd[2]).toBe(-1)
    expect(c.b.mobile).toBe(true)
  })

  it('keeps a stationary pose by identity after the command buffer grows', () => {
    const { commands } = new PartSchedule()
    const { b, out } = fixture('parked', 0)
    const { pos, fwd } = b
    commands.record(b, { ...out, drive: { forward: 0, turn: 0 } })
    for (let i = 1; i < 300; i++) commands.drive(fixture(String(i), i).b)
    let count = 0
    commands.publish({ noteCommands() { count++ } }, { wake() {} }, 0, 1 / 60)
    commands.clear()
    expect(count).toBe(300)
    expect(b.pos).toBe(pos)
    expect(b.fwd).toBe(fwd)
  })
})
