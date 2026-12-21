/// <reference types="vite/client" />
import { archivedBehavior, shippedBehavior } from './shippedParts.node'
import { expect, it } from 'vitest'
import { rigJointsJson } from '../core/parts/partPackage'
import { posableArraysJson } from '../core/rig/rigPose'
import type { PackageManifest } from './buildPackage'
import { compileDevice } from './deviceCompiler'
import { builtinKind, captureBuiltin, create, destroy, deviceSpec, driveSpec, error, stepDirect, type BehaviorInput } from './embeddedBehavior'

const rigs = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>

function open(dir: string, settings: object) {
  const base = '../../examples/parts/' + dir + '/'
  const { geometry } = rigs[base + 'rig.json']!
  const handle = create(shippedBehavior(dir), JSON.stringify(settings), rigJointsJson(geometry),
    posableArraysJson(geometry), geometry.kind === 'rig' ? geometry : undefined, 'indexed', compileDevice)
  expect(handle, dir + ' ' + error()).toBeGreaterThan(0)
  return handle
}

it('binds each shipped default to a drive, device, controller or passive placement', () => {
  const scripts: string[] = []
  for (const path of Object.keys(rigs)) {
    const dir = path.split('/').at(-2)!
    const handle = open(dir, {})
    if (!driveSpec(handle) && !deviceSpec(handle) && !builtinKind(handle)) scripts.push(dir)
    destroy(handle)
  }
  expect(Object.keys(rigs).length).toBeGreaterThan(0)
  expect(scripts).toEqual([])
})

it('keeps the actual saved script for a fork, even one with unchanged declarations', () => {
  const source = archivedBehavior('vision-camera')
  const h = create(source.replace('ctx.params.tiltDeg * DEG', '0.123'))
  try {
    expect(builtinKind(h)).toBeUndefined()
    expect(captureBuiltin(h)).toBeNull()
    expect(stepDirect(h, {}, 1 / 60)?.joints.tilt).toBe(0.123)
  } finally { destroy(h) }
})

it('restores feed state through captureBuiltin with the same random stream, mix and counts', () => {
  const source = shippedBehavior('box-spawner')
  const params = JSON.stringify({
    runTag: 'Run', countTag: 'Count', conveyorId: 'Belt',
    boxesPerMinute: 630, fixedRate: false, randomSize: true, randomColors: true,
    boxColors: '#ff0000, #777777, #00ff00', mixAttribute: 'metal, code', mixValues: 'true|00002, false|, |B5, |2',
    turnSpread: 45, turn: -13,
  })
  let restored = create(source, params)
  const continuous = create(source, params)
  try {
    expect(builtinKind(restored)).toBe('boxFeed')
    let total = 0
    for (let tick = 0; tick < 240; tick++) {
      // Resume between releases, after the run latch toggles twice.
      if (tick === 45) {
        const restore = captureBuiltin(restored)!
        expect(restore).not.toBeNull()
        destroy(restored)
        restored = create(source, params)
        restore(restored, () => { throw Error('Unexpected feed clock') })
      }
      const input: BehaviorInput = {
        used: tick === 12 || tick === 40,
        tags: { Run: tick % 36 > 4 },
        driven: tick < 80 ? undefined : { Run: true },
        conveyorSpeeds: { Belt: tick % 100 < 69 ? 1 : 0 },
      }
      const dt = tick === 50 ? 2 : 1 / 60
      const actual = stepDirect(restored, input, dt)!
      expect(actual, 'tick ' + tick).toEqual(stepDirect(continuous, input, dt))
      total += actual.spawns.length
      expect(actual.tags.Count).toBe(total)
    }
    expect(total).toBeGreaterThan(10)
  } finally {
    destroy(restored)
    destroy(continuous)
  }
})

it('passes softParcel cargoModel through productSettings on box-spawner spawns', () => {
  const soft = create(shippedBehavior('box-spawner'), JSON.stringify({
    boxesPerMinute: 600, fixedRate: true, productSettings: '{"cargoModel":"softParcel"}',
  }))
  try {
    const out = stepDirect(soft, {}, 1 / 60)!
    expect(out.spawns[0]?.params).toMatchObject({ cargoModel: 'softParcel' })
  } finally {
    destroy(soft)
  }
})
