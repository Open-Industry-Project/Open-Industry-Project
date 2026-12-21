import { describe, expect, it } from 'vitest'
import { BehaviorBus } from './behaviorBus'
import { TagLog } from './tagLog'
import type { BehaviorRecord } from './worldTypes'

// The scans for the next step are asked for as soon as the parts have run (sim/plcThread.ts). A tag written after
// that would reach a controller on its own worker a step late.
describe("a part's own tags", () => {
  it('keeps attach order when writers start late, change or leave', () => {
    const bus = new BehaviorBus()
    const a = { partId: 'a' } as BehaviorRecord
    const b = { partId: 'b' } as BehaviorRecord
    bus.add(a)
    bus.add(b)
    bus.partsPhase(true)
    bus.setPartTags(b, { Eye: false })
    expect(bus.tagWrites()).toEqual({ Eye: false })
    const rev = bus.tagRevision
    bus.setPartTags(b, { Eye: false })
    expect(bus.tagRevision).toBe(rev)
    bus.setPartTags(a, { Eye: true })
    const writes: unknown[] = []
    bus.eachTagWrite((_, value) => writes.push(value))
    expect(writes).toEqual([true, false])
    expect(bus.tagWrites()).toEqual({ Eye: false })
    bus.partsPhase(false)
    expect(bus.beamReaders()).toEqual([])
    bus.setBeams(b, {})
    expect(bus.beamReaders()).toEqual([b])
    bus.detach([b])
    expect(bus.beamReaders()).toEqual([])
    expect(bus.tagWrites()).toEqual({ Eye: true })
  })

  it('updates writer slots without changing retained scans and rebuilds on key changes', () => {
    const bus = new BehaviorBus()
    const a = { partId: 'a' } as BehaviorRecord
    const b = { partId: 'b' } as BehaviorRecord
    bus.add(a)
    bus.add(b)
    bus.partsPhase(true)
    bus.setPartTags(a, { Eye: false, Count: 1 })
    bus.setPartTags(b, { Eye: true })
    const first = bus.tagWrites()
    bus.setPartTags(a, { Eye: true, Count: 2 })
    bus.setPartTags(b, { Eye: false })
    expect(bus.tagWrites()).toEqual({ Eye: false, Count: 2 })
    expect(first).toEqual({ Eye: true, Count: 1 })
    bus.setPartTags(a, { Count: 3, Name: 'box' })
    const writes: unknown[] = []
    bus.eachTagWrite((name, value) => writes.push([name, value]))
    expect(writes).toEqual([['Count', 3], ['Name', 'box'], ['Eye', false]])
    bus.setPartTags(a, {})
    expect(bus.tagWrites()).toEqual({ Eye: false })
    bus.setPartTags(a, { Eye: true })
    expect(bus.tagWrites()).toEqual({ Eye: false })
    bus.setPartTags(b, {})
    expect(bus.tagWrites()).toEqual({ Eye: true })
  })

  it('latches declared and dynamic signals once per tick with link precedence', () => {
    const bus = new BehaviorBus()
    bus.setDrivenTags(['Run', 'Speed'])
    const signals = bus.inputs!
    const run = signals.image.slot('Run')
    bus.setInputTags({ Run: false, Speed: 1.25 })
    bus.setLinkTags({ Run: true, Label: 'A' })
    bus.beginTick(0)
    expect(signals.image.read(run)).toBe(true)
    expect(signals.image.read(signals.image.slot('Label'))).toBe('A')
    bus.setInputTags({ Run: false, Speed: 2 })
    expect(signals.image.read(signals.image.slot('Speed'))).toBe(1.25)
    bus.beginTick(1)
    expect(signals.changed).toEqual([signals.image.slot('Speed')])
    bus.setLinkTags({})
    bus.beginTick(2)
    expect(signals.image.read(run)).toBe(false)
    expect(signals.image.slot('Label')).toBe(-1)
    bus.beginTick(3)
    expect(signals.changed).toEqual([])
  })

  it('collects beam and tag changes once per reader until the next tick', () => {
    const bus = new BehaviorBus()
    const a = { partId: 'a', beamHits: {} } as BehaviorRecord
    const b = { partId: 'b', beamHits: {} } as BehaviorRecord
    const other = { partId: 'other' } as BehaviorRecord
    for (const part of [a, b, other]) bus.add(part)
    const initial = bus.beamReaders()
    bus.partsPhase(true)
    bus.beginTick(0)
    bus.setBeams(a, {})
    bus.setPartTags(a, { A: true })
    bus.setPartTags(b, { B: false })
    bus.setPartTags(other, { C: true })
    expect(bus.changedBeamReaders()).toEqual([a, b])
    bus.beginTick(1)
    bus.setPartTags(a, { A: true })
    bus.setBeams(b, {})
    expect(bus.changedBeamReaders()).toEqual([b])
    bus.partsPhase(false)
    bus.detach([a])
    expect(bus.beamReaders()).not.toBe(initial)
    expect(bus.beamReaders()).toEqual([b])
    expect(bus.changedBeamReaders()).toEqual([])
  })

  it('compares dynamic keys at the new slots and reveals the program value when an override ends', () => {
    const bus = new BehaviorBus()
    bus.setDrivenTags(['Run', 'Count'])
    bus.setInputTags({ Run: false, Count: 10 })
    bus.setLinkTags({ Run: true, A: 1, B: 'slot', C: 2 })
    bus.beginTick(0)
    const signals = bus.inputs!
    const before = signals.image.capture()
    bus.setLinkTags({ C: 2, B: 'slot' })
    bus.beginTick(1)
    expect(signals.image.names).toEqual(['Run', 'Count', 'C', 'B'])
    expect(signals.changed).toEqual([0])
    expect(signals.image.capture()()).toEqual({ Run: false, Count: 10, B: 'slot', C: 2 })
    expect(before()).toEqual({ Run: true, Count: 10, A: 1, B: 'slot', C: 2 })
    bus.setInputTags({ Run: true })
    bus.beginTick(2)
    expect(signals.changed).toEqual([0, 1])
    expect(signals.image.read(1)).toBeUndefined()
  })

  it('are written while the parts run, and refused once they have', () => {
    const bus = new BehaviorBus()
    const part = { partId: 'p1' } as BehaviorRecord
    bus.behaviors.push(part)
    expect(() => bus.setPartTags(part, { Seen: true })).toThrow(/parts phase/)
    bus.partsPhase(true)
    bus.setPartTags(part, { Seen: true })
    bus.partsPhase(false)
    expect(bus.tagWrites()).toEqual({ Seen: true })
    expect(() => bus.setPartTags(part, { Seen: false })).toThrow(/parts phase/)
    expect(bus.tagWrites()).toEqual({ Seen: true })
  })
})

// Two writers fill the tag table parts read: the program in the worker, each scan, and the links to PLCs outside
// the app, from the main thread. With several controllers a run has both (`Cell2::...` tags, core/io/controllerTag.ts),
// and neither may wipe the other's values.
describe("the parts' input tags", () => {
  it("keep the program's outputs and the links' side by side", () => {
    const bus = new BehaviorBus()
    bus.setInputTags({ Run1: true })
    bus.setLinkTags({ 'Cell2::%QX100.0': true })
    expect(bus.tags).toEqual({ Run1: true, 'Cell2::%QX100.0': true })
    // the program's next scan replaces its own layer only
    bus.setInputTags({ Run1: false })
    expect(bus.tags).toEqual({ Run1: false, 'Cell2::%QX100.0': true })
    bus.setLinkTags({ 'Cell2::%QX100.0': false })
    expect(bus.tags).toEqual({ Run1: false, 'Cell2::%QX100.0': false })
  })

  it('hand behaviors one layer as it is when the other is empty, and keep the table on a push that changes nothing', () => {
    const bus = new BehaviorBus()
    const program = { Run1: true }
    bus.setInputTags(program)
    expect(bus.tags).toBe(program)
    bus.setInputTags({ Run1: true })
    expect(bus.tags).toBe(program)
    const links = { '%QX0.0': true }
    const only = new BehaviorBus()
    only.setLinkTags(links)
    expect(only.tags).toBe(links)
  })
})

// The recording keeps every tag change at this boundary exactly (core/live/tagChanges.ts), so a pulse one step long
// that the 20 Hz frames would miss is still there.
describe('the tag change log', () => {
  it('sends bounded batches before a drain and keeps the last partial batch', () => {
    const log = new TagLog()
    const batches: number[] = []
    log.record(true, changes => batches.push(changes.length))
    for (let i = 0; i < 100_001; i++) log.part('p', 'Count', i)
    expect(log.lost).toBe(0)
    expect(batches).toEqual(Array(6).fill(16_384))
    const tail = log.drain()
    expect(tail.length).toBe(100_001 - 6 * 16_384)
    expect(tail.at(-1)!.value).toBe(100_000)
    const value = 'x'.repeat(1024 * 1024)
    log.part('p', 'Message', value)
    log.part('p', 'Message', value)
    expect(batches.at(-1)).toBe(1)
    expect(log.drain()).toHaveLength(1)
  })

  it('records transitions between signed zeros once on each side of the bus', () => {
    const bus = new BehaviorBus()
    const part = { partId: 'probe' } as BehaviorRecord
    bus.behaviors.push(part)
    bus.recordTagChanges(true)
    for (const [t, value] of [0, -0, -0, 0].entries()) {
      bus.setInputTags({ Command: value })
      bus.beginTick(t)
      bus.partsPhase(true)
      bus.setPartTags(part, { Reading: value })
      bus.partsPhase(false)
    }
    expect(bus.drainTagChanges()).toEqual([[0, 0], [1, -0], [3, 0]].flatMap(([t, value]) => [
      { t, tag: 'Command', value }, { t, tag: 'Reading', value, part: 'probe' },
    ]))
  })

  it('logs each change in both directions at its step, a one-step pulse included, and nothing while off', () => {
    const bus = new BehaviorBus()
    const eye = { partId: 'eye1' } as BehaviorRecord
    const loose = {} as BehaviorRecord // no part id: its tags reach no controller, so they are not logged
    bus.behaviors.push(eye, loose)
    const step = (t: number, inputs: Record<string, boolean>, seen: boolean): void => {
      bus.setInputTags(inputs)
      bus.beginTick(t)
      bus.partsPhase(true)
      bus.setPartTags(eye, { Seen: seen })
      bus.setPartTags(loose, { Other: seen })
      bus.partsPhase(false)
    }
    step(0, { Run: false }, false)
    expect(bus.drainTagChanges()).toEqual([])
    bus.recordTagChanges(true)
    // what parts hold already is logged on turning on
    expect(bus.drainTagChanges()).toEqual([{ t: 0, tag: 'Seen', value: false, part: 'eye1' }])
    step(0.001, { Run: false }, true)
    step(0.002, { Run: true }, false)
    step(0.003, { Run: true }, false)
    expect(bus.drainTagChanges()).toEqual([
      { t: 0.001, tag: 'Run', value: false },
      { t: 0.001, tag: 'Seen', value: true, part: 'eye1' },
      { t: 0.002, tag: 'Run', value: true },
      { t: 0.002, tag: 'Seen', value: false, part: 'eye1' },
    ])
    expect(bus.drainTagChanges()).toEqual([])
    bus.recordTagChanges(false)
    step(0.004, { Run: false }, true)
    expect(bus.drainTagChanges()).toEqual([])
  })
})
