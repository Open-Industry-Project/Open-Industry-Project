import { expect, it } from 'vitest'
import { InterventionLog, MAX_INTERVENTIONS } from './interventions'

it('folds a drag into one intervention and keeps different actions apart', () => {
  const log = new InterventionLog()
  log.accept([0, 0.1, 0.2, 0.3].map((t) => ({ t, type: 'moveBody' as const, part: 'box1' })))
  log.accept([{ t: 0.4, type: 'freezeBody', part: 'box1', on: true }, { t: 3, type: 'moveBody', part: 'box1' }])
  expect(log.all()).toEqual([
    { t: 0, type: 'moveBody', part: 'box1', until: 0.3, count: 4 },
    { t: 0.4, type: 'freezeBody', part: 'box1', on: true },
    { t: 3, type: 'moveBody', part: 'box1' },
  ])
})

it('finds the latest intervention before an event on its box or part', () => {
  const log = new InterventionLog()
  log.accept([
    { t: 1, type: 'freezeBody', part: 'pallet', on: true },
    { t: 2, type: 'grabBody', body: 7 },
    { t: 3, type: 'usePart', part: 'estop' },
    { t: 9, type: 'freezeBody', part: 'pallet', on: false },
  ])
  // authored cargo by its part id, a spawned box by its frame id, a device by the part the event is about
  expect(log.before({ t: 5, cargoPart: 'pallet' })?.t).toBe(1)
  expect(log.before({ t: 5, cargo: 7 })?.type).toBe('grabBody')
  expect(log.before({ t: 5, part: 'estop' })?.type).toBe('usePart')
  expect(log.before({ t: 5, cargo: 8, part: 'belt' })).toBeUndefined()
  // one after the event is not before it
  expect(log.before({ t: 0.5, cargoPart: 'pallet' })).toBeUndefined()
})

it('keeps the newest when a run holds more than the cap, and a new run starts empty', () => {
  const log = new InterventionLog()
  log.accept(Array.from({ length: MAX_INTERVENTIONS + 5 }, (_, i) => ({ t: i * 2, type: 'usePart' as const, part: 'b' })))
  expect(log.all().length).toBe(MAX_INTERVENTIONS)
  expect(log.all()[0]!.t).toBe(10)
  const rev = log.rev()
  log.clear()
  expect(log.all()).toEqual([])
  expect(log.rev()).toBeGreaterThan(rev)
})
