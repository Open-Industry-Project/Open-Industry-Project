import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { ComponentIR } from '../core/parts/componentIR'
import { SignalImage } from '../core/signalImage'
import { ComponentSchedule } from './componentSchedule'
import { DriveBatch } from './driveBatch'
import { FactoryKernel, instantiateKernel } from './factoryKernel'
import { PartSchedule } from './partSchedule'

it('ships a self-contained kernel matching the Rust sources without requiring a toolchain', () => {
  execFileSync(process.execPath, ['scripts/build-engine.mjs', '--verify-source'])
  const kernel = instantiateKernel()
  expect(kernel.oip_base() % 8).toBe(0)
  expect(kernel.memory.buffer.byteLength).toBe(65536)
})

it('keeps an active ramp through a rewire and releases the previous input image', () => {
  const kernel = new FactoryKernel()
  const devices = new ComponentSchedule(new ComponentIR())
  const batch = new DriveBatch()
  batch.reconcile([{
    kind: 'surfaceDrive', surface: 'linear', speedParam: 'speed', unit: 1, fpm: false,
    authored: 1, rated: 1, accelTime: 1, decelTime: 1, setpoint: 'Speed', run: '',
    running: '', velocity: '', sign: 1, cos: 1, sin: 0, radius: 0,
  }], [0])
  const schedule = new PartSchedule()
  const first = new SignalImage(['Speed', 'Other'])
  first.write(0, 1)
  kernel.bind(first, devices, batch)
  batch.bind(schedule, first, {})
  kernel.advance(devices, batch, 0.125)
  const speed = batch.ir.speed
  expect(speed[0]).toBe(0.125)
  const next = new SignalImage(['Other', 'Speed'])
  next.write(1, 0.5)
  kernel.bind(next, devices, batch)
  batch.bind(schedule, next, {})
  expect(batch.ir.speed).toBe(speed)
  expect(first.read(0)).toBe(1)
  first.write(1, -1)
  kernel.advance(devices, batch, 0.125)
  expect(speed[0]).toBe(0.25)
  const larger = new SignalImage(['Speed', 'A', 'B'])
  larger.write(0, 0.75)
  kernel.bind(larger, devices, batch)
  batch.bind(schedule, larger, {})
  kernel.advance(devices, batch, 0.125)
  expect(batch.ir.speed[0]).toBe(0.375)
  expect(next.read(1)).toBe(0.5)
  kernel.dispose()
  expect(larger.read(0)).toBe(0.75)
})
