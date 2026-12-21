import initContacts from './contactModule'
import type { Body } from './rigidWorld'
import { afterEach, describe, expect, it } from 'vitest'
import { registerPackage } from '../core/parts/partRegistry'
import type { PackageManifest } from '../core/parts/partPackage'
import { createSdkPart, defaultBuilding } from '../core/scene/scene'
import { GROUND_SIZE, SCENE_VERSION } from '../core/types'
import type { PartInstance } from '../core/types'
import { buildPackage } from './buildPackage'
import { buildingBoxes, groundHalfExtent } from './buildingColliders'
import { SimWorld } from './world'

const J = await initContacts()

it('keeps closed leaves solid and resolves repeated keys, overpainted doors and centered columns', () => {
  const b = defaultBuilding()
  Object.assign(b.params, { heightSections: 2, columnSpacing: 2, wallsVisible: false })
  b.position = [4, 0.5, 2]
  b.params.openDoors = ['2:1', '2:1', '02:0', '2:2', '3:0']
  const boxes = buildingBoxes(b)
  expect(boxes).toHaveLength(7)
  expect(boxes[0]).toEqual({ x: -8.225, y: 12.5, z: -18, hx: 12.975, hy: 12, hz: 0.2 })
  expect(boxes[1]).toEqual({ x: 18.475, y: 12.5, z: -18, hx: 10.725, hy: 12, hz: 0.2 })
  expect(boxes.slice(-2)).toEqual([-1, 19].map(x => ({ x, y: 12.5, z: 2, hx: 0.2, hy: 12, hz: 0.2 })))
  b.params.rules.push({ wall: 'personnel_door', run: 1, gap: 0, count: 1, start: 2, doorCount: 1, trailer: false })
  expect(buildingBoxes(b)).toHaveLength(6)
})

describe('groundHalfExtent', () => {
  it('keeps the default ground when every building fits on it', () => {
    const b = defaultBuilding('b') // 50 x 40 m
    expect(groundHalfExtent([b], GROUND_SIZE / 2)).toBe(GROUND_SIZE / 2)
    expect(groundHalfExtent([], GROUND_SIZE / 2)).toBe(GROUND_SIZE / 2)
  })

  it('grows to hold the floor of a building longer than the ground', () => {
    const b = defaultBuilding('b')
    b.params.lengthSections = 9 // 90 m along x
    b.params.widthSections = 5
    const half = groundHalfExtent([b], GROUND_SIZE / 2)
    expect(half).toBeGreaterThan(45)
    expect(half).toBeLessThan(47)
  })

  it('follows a building that is moved and turned', () => {
    const b = defaultBuilding('b')
    b.params.lengthSections = 6
    b.params.widthSections = 2
    b.position = [0, 0, 20]
    b.rotationY = Math.PI / 2 // the 60 m length now runs along z, from -10 to 50
    expect(groundHalfExtent([b], GROUND_SIZE / 2)).toBeGreaterThan(50)
  })
})

describe('the walls and floor of a building in a running world', () => {
  const crateManifest: PackageManifest = {
    id: 'acme.ground-crate',
    name: 'Crate',
    geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.6, 0.4, 0.4] }, offset: [0, 0, 0] }], joints: [] },
    cargo: { friction: 0.5 },
  }
  const crate = buildPackage(crateManifest, 'definePart({ params: { mass: { type: "number", default: 10 } }, step() {} })')
  registerPackage(crate)
  const bodyOf = (w: SimWorld, id: string): Body => w['boxes'].find((b) => b.partId === id)!.body
  const crateY = (w: SimWorld): number => bodyOf(w, 'crate').position[1]
  const bigBuilding = (): PartInstance => {
    const b = defaultBuilding('bld')
    b.params.lengthSections = 9
    b.params.widthSections = 5
    b.params.rules = []
    return b
  }
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
  })

  it('stops a fast crate at a closed dock door while an identical crate clears the open door', () => {
    const hall = defaultBuilding()
    hall.params.openDoors = ['2:1']
    const parts = [hall, createSdkPart(crate, 'closed', [-2.25, 1, -19.45], 0), createSdkPart(crate, 'open', [2.25, 1, -19.45], 0)]
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [crate] }, { hz: 60 })
    const closed = bodyOf(world, 'closed')
    const open = bodyOf(world, 'open')
    const innerFace = -19.8
    const outerFace = -20.2
    // A free step covers 1 m, enough to clear both the 0.4 m wall and the crate's full depth.
    for (const body of [closed, open]) body.system.velocity(body.id, [0, 0, -60])
    let gap = Infinity
    for (let i = 0; i < 3; i++) {
      world.step()
      gap = Math.min(gap, closed.position[2] - 0.2 - innerFace)
      if (i === 0) expect(open.position[2] + 0.2).toBeLessThan(outerFace)
    }
    expect(Math.abs(gap)).toBeLessThan(0.002)
  })

  it('catches a crate dropped 2 m onto the floor 40 m out in a 90 m building', () => {
    const parts = [bigBuilding(), createSdkPart(crate, 'crate', [40, 2.2, 0], 0)]
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [crate] }, { hz: 60 })
    const body = bodyOf(world, 'crate')
    let lowest = Infinity
    for (let step = 1; step <= 60; step++) {
      world.step()
      const y = body.position[1]
      lowest = Math.min(lowest, y)
      // After half a second it is still in free fall. Allow one step's travel.
      if (step === 30) expect(Math.abs(y - (2.2 - 9.81 * 0.5 ** 2 / 2))).toBeLessThan(9.81 * 0.5 / 60)
    }
    expect(lowest).toBeGreaterThan(0.2 - 0.002)
    expect(body.position[1]).toBeCloseTo(0.2, 2)
  })

  it('grows the floor when a building that reaches there is added while it runs', () => {
    const parts: PartInstance[] = [createSdkPart(crate, 'crate', [40, 0.2, 0], 0)]
    world = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [crate] }, { hz: 60 })
    world.updateScene({ version: SCENE_VERSION, parts: [bigBuilding(), ...parts], packages: [crate] })
    for (let i = 0; i < 60; i++) world.step()
    expect(crateY(world)).toBeCloseTo(0.2, 2)
  })

  it('has no floor 40 m out without a building', () => {
    world = new SimWorld(J, { version: SCENE_VERSION, parts: [createSdkPart(crate, 'crate', [40, 0.2, 0], 0)], packages: [crate] }, { hz: 60 })
    for (let i = 0; i < 60; i++) world.step()
    expect(crateY(world)).toBeLessThan(-1)
  })
})
