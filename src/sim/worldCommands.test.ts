import { expect, it } from 'vitest'
import { rigJointsJson, type PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { runComponentTrial } from './componentTrial'
import initContacts from './contactModule'
import * as behavior from './embeddedBehavior'
import { SimWorld } from './world'

const contacts = await initContacts()
const belt = buildPackage({
  id: 'test.command-belt', name: 'Belt',
  geometry: { kind: 'rig', joints: [], links: [{
    name: 'deck', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true,
  }] },
}, `definePart({
  params: {
    rate: { type: 'number', default: 1 }, ramp: { type: 'number', default: 1 },
    speed: { type: 'tag', dir: 'in', stType: 'REAL', default: 'Speed', setpointFor: 'rate' },
  },
  components: [
    { kind: 'surfaceDrive', speedParam: 'rate', setpointTagParam: 'speed', accelTimeParam: 'ramp', decelTimeParam: 'ramp' },
  ],
})`)

it('restores each belt at its own speed after a shared ramp splits', () => {
  const scene = (speed: string): SceneJSON => ({ version: SCENE_VERSION, packages: [belt], parts: [
    { type: 'part', id: 'first', packageId: belt.id, position: [0, 1, 0], rotationY: 0, params: { speed } },
    { type: 'part', id: 'second', packageId: belt.id, position: [4, 1, 0], rotationY: 0, params: {} },
  ] })
  const w = new SimWorld(contacts, scene('Speed'), { hz: 60 })
  try {
    w.setBehaviorDrivenTags(['Speed', 'Reverse'])
    w.setBehaviorInputTags({ Speed: 1, Reverse: -1 })
    for (let i = 0; i < 8; i++) w.step()
    w.updateScene(scene('Reverse'))
    w.step()
    const frame = w.frame()
    expect(frame.values!.first!.rate).toBeCloseTo(7 / 60)
    expect(frame.values!.second!.rate).toBeCloseTo(9 / 60)
    // Both setpoints now match. Their ramps still start at different speeds.
    w.updateScene(scene('Speed'))
    w.step()
    expect(w.frame().values!.first!.rate).toBeCloseTo(8 / 60)
    expect(w.frame().values!.second!.rate).toBeCloseTo(10 / 60)
    const point = w.captureContactTrial()!
    try {
      const branch = point.restore()
      try {
        expect(branch.componentState()).toBe(w.componentState())
        for (let i = 0; i < 70; i++) {
          w.step()
          branch.step()
          expect(branch.frame().values).toEqual(w.frame().values)
          expect(branch.stateHash()).toBe(w.stateHash())
        }
      } finally { branch.dispose() }
    } finally { point.dispose() }
  } finally { w.dispose() }
})

const actuator = buildPackage({
  id: 'test.command-slide', name: 'Slide',
  geometry: { kind: 'rig', links: [{
    name: 'end', shape: { kind: 'frame' }, offset: [0, 0, 0],
    lamps: [{ name: 'ready', emissive: [1, 0, 0] }],
  }], joints: [{ name: 'slide', link: 'end', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 1 }] },
}, `definePart({
  joints: ['slide'], lamps: ['ready'],
  params: {
    command: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Move' },
    light: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Light' },
  },
  components: [
    { kind: 'jointActuator', joint: 'slide', tagParam: 'command', travelSeconds: 1, stroke: 1 },
    { kind: 'indicator', lamp: 'ready', tagParam: 'light' },
  ],
})`)

const feedbackRig: PackageManifest = {
  id: 'test.feedback', name: 'Swing',
  geometry: { kind: 'rig', links: [{ name: 'arm', shape: { kind: 'frame' }, offset: [0, 0, 0] }],
    joints: [{ name: 'swing', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 0, minParam: { param: 'limit' } }] },
}
const feedbackSource = `definePart({
  joints: ['swing'],
  params: {
    command: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Open' },
    angle: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Angle' },
    limit: { type: 'number', default: -0.5 },
  },
  components: [{ kind: 'jointActuator', joint: 'swing', tagParam: 'command',
    positionTagParam: 'angle', travelSeconds: 0.5, stroke: -0.5 }],
})`

it('publishes the signed joint position after every move and retains it while the actuator sleeps', () => {
  const pkg = buildPackage(feedbackRig, feedbackSource)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { type: 'part', id: 'a', packageId: pkg.id, params: {}, position: [0, 1, 0], rotationY: 0 },
  ] }
  const w = new SimWorld(contacts, scene, { hz: 60 })
  const ref = new SimWorld(contacts, scene, { hz: 60, signalMode: 'reference' })
  try {
    for (const run of [w, ref]) run.setBehaviorDrivenTags(['Open'])
    for (let tick = 0; tick < 82; tick++) {
      const Open = (tick > 0 && tick < 7) || (tick >= 10 && tick < 45)
      for (const run of [w, ref]) {
        run.setBehaviorInputTags({ Open })
        run.step()
      }
      const position = w.frame().joints!.a!.swing!
      expect(w.behaviorTagWrites().Angle).toBe(position)
      expect(ref.behaviorTagWrites().Angle).toBe(position)
      if (tick === 1) expect(position).toBeCloseTo(-1 / 60)
      if (tick === 7) expect(position).toBeCloseTo(-5 / 60)
      if (tick === 44 || tick === 81) {
        expect(position).toBe(tick === 44 ? -0.5 : -0)
        expect(w['parts']['callCount']).toBe(0)
      }
    }
  } finally { ref.dispose(); w.dispose() }
})

it('rebinds position feedback during travel and drops it when unwired', () => {
  const result = runComponentTrial(contacts, buildPackage(feedbackRig, feedbackSource), [
    { inputs: { Open: false }, expect: { 'tags.Angle': 0 } },
    { inputs: { Open: true }, steps: 3, expect: { 'tags.Angle': -0.05 } },
    { inputs: { Open: true }, params: { angle: 'Reading' }, expect: { 'tags.Reading': -4 / 60 } },
    { inputs: { Open: true }, params: { angle: '' }, expect: { 'joints.swing': -5 / 60 } },
  ])
  expect(result.failures).toEqual([])
  expect(result.samples.map(s => s.components[0]!.outputs)).toEqual([['Angle'], ['Angle'], ['Reading'], []])
  expect(result.samples[2]!.actual['tags.Angle']).toBeUndefined()
  expect(result.samples[3]!.actual['tags.Reading']).toBeUndefined()
})

it('rejects feedback when a placement would clamp motion, leaving ordinary actuators unchanged', () => {
  const joints = rigJointsJson(feedbackRig.geometry)
  const params = JSON.stringify({ limit: -0.25 })
  expect(behavior.create(feedbackSource, params, joints)).toBe(0)
  expect(behavior.error()).toContain('within its limits [-0.25, 0]')
  expect(() => buildPackage(feedbackRig, feedbackSource.replace('stroke: -0.5', 'stroke: 0.5'))).toThrow(/limits/)
  const follower = JSON.stringify([{ name: 'swing', min: -1, max: 0, mimic: { joint: 'leader' } }])
  expect(behavior.create(feedbackSource, '{}', follower)).toBe(0)
  expect(behavior.error()).toContain('follows "leader"')
  const handle = behavior.create(feedbackSource.replace("positionTagParam: 'angle',", ''), params, joints)
  try { expect(handle).toBeGreaterThan(0) } finally { behavior.destroy(handle) }
})

function line(...commands: string[]): SceneJSON {
  return { version: SCENE_VERSION, packages: [actuator], parts: commands.map((command, i) => ({
    type: 'part', id: 'p' + i, packageId: actuator.id, params: { command, light: 'Light' + i },
    position: [i * 3, 1, 0], rotationY: 0,
  })) }
}

it('keeps motion independent when two running slides exchange PLC signals', () => {
  const w = new SimWorld(contacts, line('A', 'B', 'C'), { hz: 60 })
  try {
    w.setBehaviorDrivenTags(['A', 'B', 'C'])
    w.setBehaviorInputTags({ A: false, B: false, C: false, Light0: true })
    w.step()
    w.setBehaviorInputTags({ A: true, B: false, C: false, Light0: true })
    for (let i = 0; i < 8; i++) w.step()
    const original = w.frame()
    expect(original.joints!.p0!.slide).toBeCloseTo(8 / 60)
    w.updateScene(line('B', 'A', 'C'))
    w.step()
    expect(w.frame().joints!.p0!.slide).toBeCloseTo(7 / 60)
    expect(w.frame().joints!.p1!.slide).toBeCloseTo(1 / 60)
    expect(w.frame().joints!.p2!.slide).toBe(0)
    expect(w.frame().lamps!.p0!.ready).toBe(true)
    expect(original.joints!.p0!.slide).toBeCloseTo(8 / 60)
    const point = w.captureContactTrial()!
    try {
      const branch = point.restore()
      try {
        expect(branch.componentState()).toBe(w.componentState())
        for (let i = 0; i < 10; i++) {
          w.step()
          branch.step()
          expect(branch.frame().joints).toEqual(w.frame().joints)
          expect(branch.frame().lamps).toEqual(w.frame().lamps)
          expect(branch.stateHash()).toEqual(w.stateHash())
        }
      } finally { branch.dispose() }
    } finally { point.dispose() }
  } finally { w.dispose() }
})

it('restores pending inputs when indicator slots move during an unfinished stroke', () => {
  const scene = line('A', 'B')
  const w = new SimWorld(contacts, scene, { hz: 60 })
  const reference = new SimWorld(contacts, scene, { hz: 60, signalMode: 'reference' })
  try {
    for (const run of [w, reference]) {
      run.setBehaviorDrivenTags(['A', 'B'])
      run.setBehaviorInputTags({ A: false, B: false, Light1: true })
      run.step()
      run.setBehaviorInputTags({ A: true, B: false, Light1: true })
      for (let i = 0; i < 5; i++) run.step()
      run.setBehaviorInputTags({ A: true, B: true, Light0: true })
    }
    const point = w.captureContactTrial()!
    try {
      const branch = point.restore()
      try {
        for (let i = 0; i < 65; i++) {
          for (const run of [w, branch, reference]) {
            if (i === 7) run.setBehaviorInputTags({ Light1: true, Light0: false, A: false, B: true })
            run.step()
          }
          const frame = reference.frame()
          for (const run of [w, branch]) {
            const actual = run.frame()
            expect(actual.joints).toEqual(frame.joints)
            expect(actual.lamps).toEqual(frame.lamps)
          }
          expect(branch.componentState()).toBe(w.componentState())
        }
      } finally { branch.dispose() }
    } finally { point.dispose() }
  } finally { w.dispose(); reference.dispose() }
})
