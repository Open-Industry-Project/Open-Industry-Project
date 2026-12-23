import { afterEach, expect, it, onTestFinished } from 'vitest'
import { fromTRS } from '../../core/geometry/affine'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages } from '../../core/parts/partRegistry'
import { Assets } from './assets'
import { mount } from './fixture'
import { CUBE } from './mesh'
import type { Model } from './model'
import { RollerPhases } from './rollers'

afterEach(clearPackages)

/** A 24 mm tube with a 6 mm axle through it, in a file that is half size. */
class Roller extends Assets {
  async model(): Promise<Model> {
    return {
      roots: [0, 1],
      nodes: [
        { name: 'Axle', children: [], matrix: fromTRS(undefined, undefined, [0.006, 0.006, 0.6]), mesh: 0 },
        { name: 'Tube', children: [], matrix: fromTRS(undefined, undefined, [0.024, 0.024, 0.5]), mesh: 0 },
      ],
      meshes: [[{ mesh: CUBE, tint: false, material: { name: 'steel', color: [1, 1, 1], alpha: 1,
        metalness: 1, roughness: 0.3, doubleSided: false, unlit: false, blend: false } }]],
      images: [],
    }
  }
}

it('turns a repeated imported roller at the surface speed for its own radius', async () => {
  const f = mount({
    format: PACKAGE_FORMAT, id: 'test.rollers', name: 'Rollers', behavior: 'definePart({ step() {} })',
    params: { speed: { type: 'number', default: 0.6 }, width: { type: 'number', default: 3 } },
    assets: [{ id: 'roller', data: '', mime: 'model/gltf-binary' }],
    geometry: { kind: 'rig', joints: [], links: [{ name: 'roller', offset: [0, 0, 0], finish: 'roller',
      array: { copies: 3, step: [0.075, 0, 0] },
      shape: { kind: 'mesh', asset: 'roller', scale: 2, sizeParams: [{ axis: 2, param: 'width' }] } }] },
    conveyor: { surface: 'roller', speedParam: 'speed' },
  } as PartPackage, {}, new Roller())
  onTestFinished(f.dispose)
  await Promise.all(f.model.template.models)
  expect(f.model.slots).toHaveLength(6)
  f.advance(0.1)
  // 0.6 m/s on a 24 mm radius is 25 rad/s. The axle turns with the tube, and the length has no effect.
  const phases = f.table.rollers.snapshot()
  for (const { slot } of f.model.slots) expect(phases[2 * slot.surface.roller! + 1]).toBeCloseTo(25, 6)
})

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
