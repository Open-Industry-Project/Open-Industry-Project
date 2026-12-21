/// <reference types="vite/client" />
import { shippedBehavior } from './shippedParts.node'
import { expect, it } from 'vitest'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage, type PackageManifest } from './buildPackage'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'

const Contacts = await initContacts()
const rigs = import.meta.glob('../../examples/parts/{agv,box,gantry,pallet-dispenser,push-button,six-axis-robot,vision-camera}/rig.json', { eager: true, import: 'default' })

function pkg(dir: string) {
  const path = '../../examples/parts/' + dir + '/'
  return buildPackage(rigs[path + 'rig.json'] as PackageManifest, shippedBehavior(dir))
}

function compare(original: SimulationEngine, copy: SimulationEngine) {
  expect(copy.world.stateHash()).toBe(original.world.stateHash())
  expect(copy.world.behaviorTagWrites()).toEqual(original.world.behaviorTagWrites())
  const rig = original.world.contactRigs[0]!
  const fresh = copy.world.contactRigs[0]!
  expect(fresh.rec.joints).toEqual(rig.rec.joints)
  expect(fresh.rec.heldGrips).toEqual(rig.rec.heldGrips)
  expect(fresh.rec.heldWidths).toEqual(rig.rec.heldWidths)
  expect(fresh.settleSteps).toBe(rig.settleSteps)
}

it('keeps an accepted route, latched button, camera pose and sleeping dispenser clock', () => {
  const truck = pkg('agv'), button = pkg('push-button'), camera = pkg('vision-camera'), dispenser = pkg('pallet-dispenser')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [truck, button, camera, dispenser], parts: [
    { type: 'part', packageId: truck.id, id: 'truck', position: [0, 0, 0], rotationY: 0,
      params: { executeTag: 'Go', commandTag: 'Cmd', doneTag: 'Done', driveSpeed: 3, waypoints: [[0, 0, 0], [4, 0, 0, 0.2]] } },
    { type: 'part', packageId: button.id, id: 'button', position: [0, 1, 4], rotationY: 0,
      params: { tag: 'Latched', momentary: false } },
    { type: 'part', packageId: camera.id, id: 'camera', position: [0, 3, 6], rotationY: 0, params: { tiltDeg: 17 } },
    { type: 'part', packageId: dispenser.id, id: 'stock', position: [0, 0, 10], rotationY: 0,
      params: { stock: 0, autoFeed: false, autoRefill: false } },
  ] }
  const run = new SimulationEngine(Contacts, scene, { hz: 60, recordInputs: true })
  try {
    run.input({ type: 'usePart', partId: 'button' })
    run.input({ type: 'setTags', tags: { Go: true, Cmd: 1 } })
    for (let i = 0; i < 22; i++) run.step()
    expect(run.world.behaviorTagWrites()).toMatchObject({ Latched: true, Done: false })
    const point = run.nativeCheckpoint()!
    try {
      const copy = point.restore()
      try {
        const blink = new Set<boolean>()
        for (let i = 0; i < 150; i++) {
          if (i === 70) for (const engine of [run, copy]) engine.input({ type: 'usePart', partId: 'button' })
          run.step()
          copy.step()
          compare(run, copy)
          const frame = run.world.frame()
          blink.add(!!frame.lamps?.stock?.low)
          expect(copy.world.frame().lamps).toEqual(frame.lamps)
          expect(copy.world.frame().joints).toEqual(frame.joints)
        }
        expect(blink.size).toBe(2)
        expect(copy.world.behaviorTagWrites()).toMatchObject({ Latched: false, Done: true })
        expect(copy.world.contactRigs[0]!.rec.pos[0]).toBeGreaterThan(3.9)
      } finally { copy.dispose() }
    } finally { point.dispose() }
  } finally { run.dispose() }
})

it('forks a moving gantry with a closed vacuum gripper and releases the load independently', () => {
  const gantry = pkg('gantry'), box = pkg('box')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [gantry, box], parts: [
    { type: 'part', packageId: gantry.id, id: 'bridge', position: [0, 0, 0], rotationY: 0,
      params: { executeTag: 'Go', doneTag: 'Done', gripperTag: 'Grip', commandTag: 'Cmd',
        waypoints: [[0, 0, 0], [0.9, 0.3, 0]] } },
    { type: 'part', packageId: box.id, id: 'load', position: [0.04, 0.56, 0.03], rotationY: 0.2, params: {} },
  ] }
  const run = new SimulationEngine(Contacts, scene, { hz: 60, recordInputs: true })
  try {
    const grip = { Grip: true, Go: true, Cmd: 1 }
    run.input({ type: 'setTags', tags: grip })
    for (let i = 0; i < 16; i++) run.step()
    const rig = run.world.contactRigs[0]!
    expect(rig.rec.heldGrips?.gripper).toBe(true)
    expect(run.world.frame().positions[0]).toBeGreaterThan(0.04)
    expect(run.world.behaviorTagWrites().Done).toBe(false)
    const checkpoint = run.nativeCheckpoint()!
    try {
      const copy = checkpoint.restore()
      try {
        expect(copy.world.phaseMs.solver).toBe(0)
        compare(run, copy)
        for (let i = 0; i < 156; i++) {
          if (i === 100) for (const engine of [run, copy]) engine.input({ type: 'setTags', tags: { ...grip, Grip: false } })
          run.step()
          copy.step()
          compare(run, copy)
        }
        expect(copy.world.behaviorTagWrites().Done).toBe(true)
        expect(rig.rec.heldGrips?.gripper).toBe(false)
        expect(copy.world.frame().positions[1]).toBeLessThan(0.4)
      } finally { copy.dispose() }
      const fork = checkpoint.restore()
      try {
        for (let i = 0; i < 156; i++) fork.step()
        expect(fork.world.contactRigs[0]!.rec.heldGrips?.gripper).toBe(true)
        expect(fork.world.frame().positions[1]).toBeCloseTo(0.56)
      } finally { fork.dispose() }
    } finally { checkpoint.dispose() }
  } finally { run.dispose() }
})

it('resumes a powered arm in a job, including a brake, wait, grip and return move', () => {
  const arm = pkg('six-axis-robot')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [arm], parts: [
    { type: 'part', packageId: arm.id, id: 'arm', position: [0, 0, 0], rotationY: 0,
      params: { executeTag: 'Go', commandTag: 'Cmd', doneTag: 'Done', busyTag: 'Busy', enableTag: 'Enable',
        waypoints: [[0, -45, 90, 25, 75, 0], [90, -15, 55, 0, 80, 0]],
        jobs: [[1, 1, 1, 0, 0], [1, 2, 1, 0, 0], [1, 3, 0.2, 0, 0], [1, 1, 0, 0, 0]] } },
  ] }
  const run = new SimulationEngine(Contacts, scene, { hz: 60, recordInputs: true })
  try {
    const start = { Go: true, Cmd: 1, Enable: true }
    run.input({ type: 'setDrivenTags', tags: Object.keys(start) })
    run.input({ type: 'setTags', tags: start })
    for (let i = 0; i < 22; i++) run.step()
    expect(run.world.behaviorTagWrites().Busy).toBe(true)
    expect(run.world.contactRigs[0]!.rec.joints!.j1).toBeGreaterThan(0)
    const checkpoint = run.nativeCheckpoint()!
    try {
      const copy = checkpoint.restore()
      try {
        compare(run, copy)
        for (let i = 0; i < 240; i++) {
          if (i === 5 || i === 30) for (const engine of [run, copy]) {
            engine.input({ type: 'setTags', tags: { ...start, Enable: i === 30 } })
          }
          run.step()
          copy.step()
          compare(run, copy)
        }
        expect(copy.world.behaviorTagWrites().Done).toBe(true)
        expect(copy.world.contactRigs[0]!.rec.joints!.j1).toBe(0)
      } finally { copy.dispose() }
    } finally { checkpoint.dispose() }
  } finally { run.dispose() }
})
