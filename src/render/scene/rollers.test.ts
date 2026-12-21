import { expect, it } from 'vitest'
import { RollerPhases } from './rollers'

it('anchors each drive once until its angular speed changes', () => {
  const phases = new RollerPhases()
  const a = phases.allocate(), b = phases.allocate()
  phases.drive(a, 2)
  phases.drive(b, -2)
  const revision = phases.revision
  phases.setTime(0.125)
  const anchor = phases.snapshot()
  expect([...anchor]).toEqual([0.25, 2, -0.25, -2])
  phases.drive(a, 2)
  phases.setTime(4.125)
  expect(phases.revision).toBe(revision)
  expect([...anchor]).toEqual([0.25, 2, -0.25, -2])
  expect([phases.get(a), phases.get(b)]).toEqual([0x3b61bd8b, 0xbb61bd8b])
  phases.drive(a, -2)
  phases.drive(b, NaN)
  expect(phases.revision).toBe(revision + 2)
  expect([...phases.snapshot()]).toEqual([8.25 % (2 * Math.PI), -2, -8.25 % (2 * Math.PI), 0])
})

it('publishes resets, empty layouts and reused rows even while stopped', () => {
  const phases = new RollerPhases()
  const base = phases.revision
  const a = phases.allocate(), b = phases.allocate()
  expect(phases.revision).toBe(base + 2)
  phases.drive(a, 1)
  phases.setTime(1)
  phases.drive(a, 0)
  const stopped = phases.revision
  phases.reset(a)
  expect(phases.revision).toBe(stopped + 1)
  expect([...phases.snapshot()]).toEqual([0, 0, 0, 0])
  phases.release(a)
  expect(phases.allocate()).toBe(a)
  expect(phases.revision).toBe(stopped + 3)
  phases.release(a)
  phases.release(b)
  expect(phases.revision).toBe(stopped + 5)
  expect(phases.snapshot()).toHaveLength(0)
})
