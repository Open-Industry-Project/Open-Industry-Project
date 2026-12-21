import { expect, it } from 'vitest'
import { SignalImage } from './signalImage'

it('commits sparse part writes in order and keeps older scan captures stable', () => {
  const image = new SignalImage(['Ready', 'Speed', 'Label', 'Ready'], [false, 2, 'A', true])
  image.bindNumbers(new Float64Array(4))
  const old = image.capture()
  image.queue(0, true)
  image.queue(2, 'B')
  image.queue(3, false)
  image.flush()
  expect(old()).toEqual({ Ready: true, Speed: 2, Label: 'A' })
  expect(image.capture()()).toEqual({ Ready: false, Speed: 2, Label: 'B' })
  const revision = image.revision
  image.queue(1, -0)
  image.queue(1, 0)
  image.flush()
  expect(image.revision).toBe(revision + 2)
  expect(Array.from(image.slotNumbers)).toEqual([1, 0, 0, 0])
  image.latch({ Ready: true, Speed: 0, Label: 'B' }, false, [])
  image.queue(2, 'C')
  image.flush()
  expect(image.read(2)).toBe('C')
})

it('preserves signal types, signed zero and exceptional PLC values as a slot changes type', () => {
  const signals = new SignalImage(['A'])
  for (const value of [false, true, 0, -0, -2147483648, 2147483648, 3.25, NaN, Infinity, -Infinity, '', 'LOT-7', undefined]) {
    signals.write(0, value)
    expect(signals.read(0)).toBe(value)
  }
})

it('retains an immutable scan across a column replacement and resolves names on demand', () => {
  const image = new SignalImage(['A', 'A', 'Name', 'Offset', 'Active'])
  image.bindNumbers(new Float64Array(5))
  image.write(0, true)
  image.write(2, 'first')
  image.write(3, -0)
  image.write(4, false)
  const first = image.capture()
  expect(image.capture()).toBe(first)
  image.bindNumbers()
  image.write(1, 2)
  image.write(2, 'second')
  image.write(3, NaN)
  const second = image.capture()
  expect(second).not.toBe(first)
  expect(second()).toEqual({ A: 2, Name: 'second', Offset: NaN, Active: false })
  expect(first()).toEqual({ Name: 'first', Offset: -0, Active: false })
  expect(first()).toBe(first())
})

it('compiles ordered input bindings with late writers and missing names', () => {
  const image = new SignalImage(['Run', 'Weight', 'Run'])
  const slots = image.bind(['Run', 'Absent', 'Weight'])
  expect(slots).toEqual(Int32Array.of(2, -1, 1))
  image.write(0, true)
  image.write(1, 10.5)
  image.write(2, false)
  expect(Array.from(slots, i => image.read(i))).toEqual([false, undefined, 10.5])
  image.write(2, true)
  expect(image.read(slots[0]!)).toBe(true)
})

it('reads numeric component slots without converting text or losing real values', () => {
  const image = new SignalImage(['speed'])
  expect(image.numeric(-1)).toBe(0)
  expect(image.numeric(0)).toBe(0)
  for (const value of [true, false, 3, -0, 1.25, NaN, Infinity, '19', undefined]) {
    image.write(0, value)
    expect(image.numeric(0)).toBe(typeof value === 'number' ? value : value === true ? 1 : 0)
  }
})

it('binds and releases numeric storage without leaving an old signal image on reused memory', () => {
  const image = new SignalImage(['A', 'B', 'C'])
  image.write(0, true)
  image.write(1, -0)
  image.write(2, 'active')
  const column = new Float64Array(3).fill(7)
  image.bindNumbers(column)
  expect([...column]).toEqual([1, -0, 0])
  image.write(0, 'stopped')
  image.write(1, 0.125)
  image.write(2, false)
  expect([...column]).toEqual([0, 0.125, 0])
  image.bindNumbers()
  column.fill(8)
  expect(image.read(0)).toBe('stopped')
  expect(image.numeric(1)).toBe(0.125)
  expect(image.read(2)).toBe(false)
})

it('wakes on the exact changes seen by a captured image in a bulk latch', () => {
  const image = new SignalImage(['A', 'B', 'C', 'D', 'E'])
  const shared = new Float64Array(5)
  image.bindNumbers(shared)
  const changed: number[] = []
  image.latch({ A: 0, B: NaN, C: true, D: 'off' }, true, changed)
  expect(changed).toEqual([0, 1, 2, 3, 4])
  const first = image.capture()
  changed.length = 0
  const next = { A: -0, B: NaN, C: 1, D: 'on' }
  image.latch(next, false, changed)
  expect(changed).toEqual([0, 2, 3])
  expect([...shared]).toEqual([-0, NaN, 1, 0, 0])
  expect(first()).toEqual({ A: 0, B: NaN, C: true, D: 'off' })
  const second = image.capture()
  expect(second()).toEqual(next)
  changed.length = 0
  image.latch(next, false, changed)
  expect(changed).toEqual([])
  expect(image.capture()).toBe(second)
  image.write(3, 'on')
  expect(image.capture()).toBe(second)
  image.write(3, 'new')
  expect(image.read(3)).toBe('new')
  expect(second()).toEqual(next)
})
