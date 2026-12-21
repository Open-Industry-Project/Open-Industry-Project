import { expect, it } from 'vitest'
import { SignalImage, type SignalValue } from '../core/signalImage'
import { ProjectTestBus } from './projectTestBus'
import { TestEvaluator, type TestSpec } from '../core/project/projectTest'
import { TestSchedule, phase } from '../core/observationModule'

function devices() {
  return {
    stepCount: 1,
    image: new SignalImage(['Eye', 'Speed']),
    writes: 0,
    commands: {} as Record<string, SignalValue>,
    behaviorSignals() { return this.image },
    behaviorTagWrites() { this.writes++; return this.image.capture()() },
    setBehaviorInputTags(tags: Record<string, SignalValue>) { this.commands = tags },
  }
}

it('restores event cursors, completed checks and open stretches into independent trials', () => {
  const spec: TestSpec = { duration: 5, checks: [
    { at: 1, tag: 'Count', equals: 7 },
    { lasts: { min: 1, max: 2 }, tag: 'Run', equals: true },
  ] }
  function trial(late: number) {
    const schedule = new TestSchedule()
    schedule.queue(phase.action, [{ at: late }, { at: 0.5 }, { at: 0.5 }])
    const bus = new ProjectTestBus(devices(), [{ at: 0.5, tag: 'Count', value: 7 }], [], schedule)
    return { schedule, bus, checks: new TestEvaluator(spec) }
  }
  const base = trial(4)
  base.bus.advance(1)
  expect(base.schedule.due(phase.action, 1)).toBe(1)
  expect(base.schedule.due(phase.action, 1)).toBe(2)
  base.checks.sample(1, { ...base.bus.overlay, Run: true })
  const resume = base.bus.capture(), restore = base.checks.capture()
  for (const late of [2.5, 4]) {
    const branch = trial(late)
    resume(branch.bus)
    restore(branch.checks)
    expect(branch.schedule.due(phase.action, 1.5)).toBe(-1)
    expect(branch.schedule.due(phase.action, late)).toBe(0)
    branch.checks.sample(late, { Count: 9, Run: false })
    const result = branch.checks.finalize()
    expect(result.checks[0]).toMatchObject({ ok: true, detail: 'Count = 7 at t=1s' })
    expect(result.checks[1]!.ok).toBe(late === 2.5)
    expect(branch.checks.finalize()).toEqual(result)
  }
})

it('binds a scheduled input beside live slots and retains each scan across edits and rewiring', () => {
  const world = devices()
  world.image.write(0, true)
  world.image.write(1, 3)
  const bus = new ProjectTestBus(world, [
    { at: 1, tag: 'Eye', value: false },
    { at: 0, tag: 'Code', value: { text: 'B' } },
    { at: 1, tag: 'Code', value: { text: 'C' } },
  ], [])
  const names = ['Eye', 'Speed', 'Code', 'Absent']
  const read = () => {
    const source = bus.behaviorSignals()!
    return Array.from(source.bind(names), i => source.read(i))
  }
  bus.advance(0)
  const first = bus.behaviorSignals()!
  const saved = first.capture!()
  const shadow = bus.observer()
  expect(shadow.behaviorSignals!()).toBe(first)
  world.image.write(1, 6)
  bus.advance(0.5)
  expect(bus.behaviorSignals()).toBe(first)
  expect(read()).toEqual([true, 6, 'B', undefined])
  bus.advance(1)
  expect(read()).toEqual([false, 6, 'C', undefined])
  world.image = new SignalImage(['Code', 'Speed', 'Eye', 'New'])
  world.image.write(2, true)
  world.image.write(1, 4)
  expect(read()).toEqual([false, 4, 'C', undefined])
  expect(saved()).toEqual({ Eye: true, Speed: 3, Code: 'B' })
  expect(world.writes).toBe(0)
  expect(bus.behaviorSignals()!.capture!()()).toEqual(bus.behaviorTagWrites())
})

it('holds both sides independently until release and ignores the comparison controller outputs', () => {
  const world = devices()
  const fault = { kind: 'commsLoss', at: 1, until: 3 } as const
  const bus = new ProjectTestBus(world, [
    { tag: 'Eye', at: 1, value: true }, { tag: 'Eye', at: 2, value: false },
  ], [
    { fault, side: 'toPlc', forced: { Eye: false, Lost: true }, idle: { Lost: false }, hold: true },
    { fault, side: 'toPart', forced: { Run: false }, hold: true },
  ])
  bus.advance(0)
  expect(bus.faultToPlc).toEqual({ Lost: false })
  bus.setBehaviorInputTags({ Run: true })
  bus.advance(1)
  bus.setBehaviorInputTags({ Run: false })
  bus.observer().setBehaviorInputTags({ Run: true })
  bus.advance(2)
  expect(bus.faultToPlc).toEqual({ Eye: true, Lost: true })
  bus.drive()
  expect(world.commands).toEqual({ Run: true, Eye: false })
  const held = world.commands
  bus.advance(2.5)
  bus.drive()
  expect(world.commands).toBe(held)
  bus.advance(3)
  expect(bus.behaviorTagWrites()).toEqual({ Lost: false, Eye: false })
  bus.drive()
  expect(world.commands).toEqual({ Run: false, Eye: false })
  expect(held.Run).toBe(true)
})
