import { expect, it } from 'vitest'
import type { ComponentOp, DriveOp } from '../core/parts/componentProgram'
import { compatibleOutputs, componentSuccessors, driveMigration, KEEP_ENCODER, KEEP_SPEED } from './componentMigration'

const eye: ComponentOp = { kind: 'presence', beam: 'eye', range: 2, tag: 'seen', nc: false, mark: '' }
const gate: ComponentOp = {
  kind: 'gate', joint: 'gate', tag: 'run', initial: false, hand: 'manual', stroke: 0.12, rate: 1, nc: false,
}

it('matches named programs and motion after reordering while a moved sensor samples again', () => {
  const first: ComponentOp = { kind: 'logic', name: 'first', inputs: [], outputs: [], modes: [], fields: [], code: [], registers: [] }
  const second = { ...first, name: 'second' }
  const moved = { ...gate, tag: 'run2', rate: 0.5 }
  const matches = componentSuccessors([eye, first, gate, second], [moved, second, eye, first])
  expect(componentSuccessors([gate], [{ ...gate, hand: 'other' }])).toEqual([undefined])
  expect(matches).toEqual([undefined, first, moved, second])
})

it('pairs duplicate lamp timers once each and compares the full ordered lamp list', () => {
  const bank: ComponentOp = {
    kind: 'lampBank', lamps: ['a', 'b'], tag: 'mask', mask: 3, value: 0, maskParam: 'pattern', testSeconds: 1,
  }
  const a = { ...bank }, b = { ...bank }
  const wide = { ...bank, lamps: Array.from({ length: 16 }, (_, i) => 'lamp' + i) }
  const matches = componentSuccessors([bank, bank, bank, wide], [
    { ...bank, lamps: ['a,b'] }, a, { ...wide, lamps: [...wide.lamps.slice(0, 15), 'other'] }, b,
  ])
  expect(matches[0]).toBe(a)
  expect(matches[1]).toBe(b)
  expect(matches.slice(2)).toEqual([undefined, undefined])
})

it('keeps physical writers in order through edits to sensors and tag bindings', () => {
  const grip: ComponentOp = { kind: 'gripper', gripper: 'tool', requires: -1, tag: 'hold' }
  const before = [gate, grip]
  expect(compatibleOutputs(before, [eye, { ...gate, tag: 'new' }, grip])).toBe(true)
  expect(compatibleOutputs(before, [grip, gate])).toBe(false)
  expect(compatibleOutputs(before, [gate])).toBe(false)
  expect(compatibleOutputs(before, [gate, { ...grip, gripper: 'tip' }])).toBe(false)
})

it('keeps drive speed independently of encoder bindings and clears missing encoders between edits', () => {
  const encoder = { encoderKey: '', pulseKey: 'edge', pitch: 0.01 }
  const op: DriveOp = {
    kind: 'surfaceDrive', surface: 'linear', sign: 1, speedParam: 'speed', unit: 1, fpm: false, authored: 1,
    rated: 1, accelTime: 0.1, decelTime: 0.1, setpoint: '', run: '', running: '', velocity: '', cos: 1, sin: 0, radius: 1, encoder,
  }
  expect(driveMigration(op, { ...op, accelTime: 1 })).toBe(KEEP_SPEED | KEEP_ENCODER)
  expect(driveMigration(op, { ...op, encoder: undefined })).toBe(KEEP_SPEED)
  for (const edit of [{ pitch: 0.02 }, { pulseKey: 'tick' }, { encoderKey: 'distance' }]) {
    expect(driveMigration(op, { ...op, encoder: { ...encoder, ...edit } })).toBe(KEEP_SPEED)
  }
  expect(driveMigration(op, { ...op, sign: -1 })).toBe(0)
  expect(driveMigration(op, { ...op, surface: 'roller' })).toBe(0)
})
