import { expect, it } from 'vitest'
import {
  axisHome, axisMoveAbsolute, axisMoveRelative, axisPower, axisReleaseStop, axisStop, createAxis, stepAxis, type Axis,
} from './motionAxis'
import { advanceMotion, MotionRows } from './motionRows'

const config = { min: -1, max: 1, maxVelocity: 2, maxAccel: 4, homingTicks: 2 }

it('matches the plain axis through home, buffered moves, stop release and limit braking', () => {
  const plain = createAxis(config)
  const typed = new MotionRows(1).add(plain)
  const move = { velocity: 1 }
  function command(axis: Axis, tick: number) {
    switch (tick) {
      case 0: axisPower(axis, true); axisHome(axis, 0); break
      case 4: axisMoveAbsolute(axis, 0.25, move); break
      case 6: axisMoveRelative(axis, -0.5, { ...move, buffered: true }); break
      case 50: axisStop(axis); break
      case 80: axisReleaseStop(axis); break
      case 90: axisMoveAbsolute(axis, 2, move); break
    }
  }
  for (let i = 0; i < 240; i++) {
    command(plain, i)
    command(typed, i)
    stepAxis(plain, 1 / 60)
    advanceMotion(typed, 1 / 60)
    for (const key of Object.keys(plain) as Array<keyof Axis>) expect(typed[key]).toEqual(plain[key])
  }
  expect(typed.state).toBe('errorStop')
})

it('keeps a scan baseline independent of queue consumption and outcome writes', () => {
  const rows = new MotionRows(2)
  const base = rows.add(createAxis(config))
  const sample = rows.add(base)
  axisPower(base, true)
  axisMoveAbsolute(base, 0.2, { velocity: 1 })
  axisMoveRelative(base, 0.3, { velocity: 1, buffered: true })
  sample.copyState(base)
  for (let i = 0; i < 120; i++) advanceMotion(sample, 1 / 60)
  expect(sample.x).toBe(0.5)
  expect(base.x).toBe(0)
  expect(base.queue).toHaveLength(1)
  expect(base.outcomes).toHaveLength(0)
  sample.copyState(base)
  expect(sample.x).toBe(0)
  expect(sample.queue).toHaveLength(1)
  expect(sample.outcomes).toHaveLength(0)
})

it('copies new outcomes after the bounded history fills and its length stops changing', () => {
  const rows = new MotionRows(2)
  const base = rows.add(createAxis(config))
  const sample = rows.add(base)
  axisPower(base, true)
  for (let i = 0; i < 40; i++) {
    axisMoveAbsolute(base, i % 2 ? 0.25 : 0, { velocity: 1 })
    advanceMotion(base, 1)
    sample.copyState(base)
    expect(sample.outcomes).toEqual(base.outcomes)
  }
  expect(sample.outcomes).toHaveLength(32)
})
