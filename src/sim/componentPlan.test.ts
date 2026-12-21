import { feederScene } from './fixtures/oipFeeder'
import initContacts from './contactModule'
import { expect, it } from 'vitest'
import { cargoRoleOf } from '../core/flow/lineGraph'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import type { BehaviorBus } from './behaviorBus'
import { buildPackage } from './buildPackage'
import { validatePart } from './validatePart'
import { contactFactory, SimulationEngine } from './engine'
import { inputPage } from './runLog'
import { saveProjectRun } from './projectCheckpoint'
import { resumeCheckpoint } from './reproduce'
import { SimWorld } from './world'

const manifest: PackageManifest = {
  id: 'test.station', name: 'Station',
  geometry: {
    kind: 'rig',
    links: [
      { name: 'belt', shape: { kind: 'box', size: [4, 0.1, 1] }, offset: [0, -0.25, 1], conveys: true },
      { name: 'eye', shape: { kind: 'frame' }, offset: [0, 0, 0], beam: { range: 2 },
        lamps: [{ name: 'ready', emissive: [1, 0, 0] }] },
      { name: 'a', shape: { kind: 'frame' }, offset: [0, 0, 0] },
      { name: 'b', shape: { kind: 'frame' }, offset: [0, 0, 0] },
    ],
    joints: [
      { name: 'lift', link: 'a', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 1 },
      { name: 'slide', link: 'b', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 1 },
    ],
  },
}

it.each([
  ["{ kind: 'indicator', lamp: 'ready', tagParam: 'bit', whenExtended: 'slide' }", 'preceding cylinder'],
  ["{ kind: 'gripper', gripper: 'a', tagParam: 'bit' }", 'unknown grip'],
  ["{ kind: 'despawner', zone: 'a' }", 'unknown zone'],
  ["{ kind: 'spawner', intervalParam: 'seconds', productParam: 'product', offset: [0, 0] }", 'Invalid spawn offset'],
])('rejects invalid component wiring %s', (component, error) => {
  const result = validatePart(manifest, `definePart({
    lamps: ['ready'], grippers: ['a'],
    params: {
      bit: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Run' },
      seconds: { type: 'number', default: 1 }, product: { type: 'string', default: 'oip.box' },
    },
    components: [${component}],
  })`)
  expect(result.diagnostics.map(d => d.message).join(' ')).toContain(error)
})

it.each(['sdk', 'oip'] as const)('gates a %s grip and source on full extension and lets a downstream sink see the new box', async language => {
  const { scene, source, sink } = feederScene(language)
  expect(cargoRoleOf(source)).toBe('feed')
  expect(cargoRoleOf(sink)).toBe('sink')
  const contacts = await initContacts()
  const actual = new SimWorld(contacts, scene, { hz: 60 })
  const ref = new SimWorld(contacts, scene, { hz: 60, signalMode: 'reference' })
  let copy: SimWorld | undefined
  try {
    const bus = (actual as unknown as { bus: BehaviorBus }).bus
    for (const w of [actual, ref]) w.setBehaviorDrivenTags(['Move', 'Run', 'Block'])
    let first = -1
    for (let tick = 0; tick < 80; tick++) {
      if (tick === 27) {
        const point = actual.captureContactTrial()!
        expect(point).not.toBeNull()
        try { copy = point.restore() } finally { point.dispose() }
        expect(copy.componentState()).toBe(actual.componentState())
      }
      const run = tick !== 34
      for (const w of copy ? [actual, ref, copy] : [actual, ref]) {
        w.setBehaviorInputTags({ Move: tick < 38, Run: run, Block: tick === 35 })
        w.step()
      }
      expect(bus.plan.devices.count).toBe(2)
      const a = actual.frame(), b = ref.frame()
      expect([a.joints, a.lamps, a.displays]).toEqual([b.joints, b.lamps, b.displays])
      const tags = actual.behaviorTagWrites()
      expect(tags, 'tick ' + tick).toEqual(ref.behaviorTagWrites())
      if (copy) {
        expect(copy.behaviorTagWrites(), 'tick ' + tick).toEqual(tags)
        expect(copy.componentState()).toBe(actual.componentState())
        expect(copy.stateHash()).toBe(actual.stateHash())
      }
      const extended = a.joints!.p!.slide === 1
      expect(bus.behaviors[0]!.grips!.hand).toBe(extended && run)
      if (extended && first < 0) first = tick
      const made = first < 0 ? 0 : tick < first + 6 ? 1 : tick < 35 ? 2 : 3
      expect(tags.Made).toBe(made)
      expect(tags.Done).toBe(tick === 35 ? 2 : made)
    }
    expect(first).toBeGreaterThanOrEqual(23)
    expect(first).toBeLessThanOrEqual(24)

    // Rewire both counters between deliveries. The uninterrupted world
    // supplies the expected delivery ticks and the cumulative count.
    for (const w of [actual, ref]) w.setBehaviorInputTags({ Move: true, Run: true, Block: false })
    for (let i = 0; i < 42; i++) {
      if (i === 27) actual.updateScene({ ...scene, parts: scene.parts.map(p => {
        if (p.type !== 'part') throw Error('Expected a device')
        const params = p.id === 'p' ? { ...p.params, count: 'Sent' } : { ...p.params, countTag: 'Received' }
        return { ...p, params }
      }) })
      actual.step()
      ref.step()
      if (i < 27) continue
      const written = actual.behaviorTagWrites()
      expect(written.Sent).toBe(ref.behaviorTagWrites().Made)
      expect(written.Received).toBe(ref.behaviorTagWrites().Done)
      expect(written.Made).toBeUndefined()
      expect(written.Done).toBeUndefined()
    }
    expect(actual.behaviorTagWrites().Sent).toBeGreaterThan(4)
  } finally { copy?.dispose(); actual.dispose(); ref.dispose() }
})

it('matches individual casts while active presence rows share the moving cargo grid', async () => {
  const pkg = buildPackage(manifest, `definePart({
    params: {
      seen: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Seen' },
      range: { type: 'number', default: 1.2 },
    },
    components: [{ kind: 'presence', beam: 'eye', rangeParam: 'range', tagParam: 'seen' }],
  })`)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'a', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
    { id: 'b', type: 'part', packageId: pkg.id, position: [6, 1, 0], rotationY: 0, params: { seen: 'Second' } },
  ] }
  const actual = new SimWorld(await initContacts(), scene)
  const ref = new SimWorld(await initContacts(), scene, { castAllBeams: true })
  try {
    for (const w of [actual, ref]) {
      for (let i = 0; i < 64; i++) w.spawnBoxAt(20 + i, 5, 1, 0.1, 0.1, 0.1)
      for (const x of [0, 6]) w.spawnBoxAt(x, 1.3, 1, 0.1, 0.1, 0.1)
    }
    const seen = new Set()
    for (let tick = 0; tick < 36; tick++) {
      actual.step()
      ref.step()
      expect(actual.frame().beamHits).toEqual(ref.frame().beamHits)
      expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
      seen.add(actual.behaviorTagWrites().Seen)
    }
    expect(seen).toEqual(new Set([false, true]))
  } finally { actual.dispose(); ref.dispose() }
})

const station = `definePart({
  joints: ['lift', 'slide'], lamps: ['ready'],
  params: {
    up: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Up' },
    out: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Extend' },
    lamp: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Lamp' },
    seen: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Seen' },
    range: { type: 'number', default: 2 },
    hand: { type: 'boolean', default: false },
    rate: { type: 'number', default: 1 },
    ramp: { type: 'number', default: 0.3 },
    pitch: { type: 'number', default: 0.05 },
    command: { type: 'tag', dir: 'in', stType: 'REAL', default: 'Speed', setpointFor: 'rate' },
    metres: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Travel' },
    pulse: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Pulse' },
  },
  components: [
    { kind: 'surfaceDrive', speedParam: 'rate', setpointTagParam: 'command', accelTimeParam: 'ramp', decelTimeParam: 'ramp' },
    { kind: 'encoder', distanceTagParam: 'metres', pulseTagParam: 'pulse', pitchParam: 'pitch' },
    { kind: 'jointActuator', joint: 'lift', tagParam: 'up', activeParam: 'hand', travelSeconds: 0.25, stroke: 0.5 },
    { kind: 'presence', beam: 'eye', rangeParam: 'range', tagParam: 'seen' },
    { kind: 'indicator', lamp: 'ready', tagParam: 'lamp' },
    { kind: 'jointActuator', joint: 'slide', tagParam: 'out', travelSeconds: 0.5, stroke: 1 },
  ],
})`

it.each(['presence', 'distance'])('wakes a %s station only for its inputs while publishing distance and counting travel', async kind => {
  const source = kind === 'presence' ? station : station
    .replace("kind: 'presence'", "kind: 'distance'")
    .replace("stType: 'BOOL', default: 'Seen'", "stType: 'REAL', default: 'Seen'")
  const pkg = buildPackage(manifest, source)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const actual = new SimWorld(await initContacts(), scene)
  const ref = new SimWorld(await initContacts(), scene, { signalMode: 'reference' })
  try {
    const worlds = [actual, ref]
    const ids = worlds.map(w => {
      w.setBehaviorDrivenTags(['Lamp'])
      w.setBehaviorInputTags({ Speed: 1, Lamp: false })
      const id = w.spawnBoxAt(0, 1, 1, 0.1, 0.1, 0.1)
      w.grabBody(id)
      for (let i = 0; i < 100; i++) w.step()
      return id
    })
    const before = actual.behaviorTagWrites().Travel as number
    const execution = actual['parts']
    let distance = actual.frame().beamHits!.p!.eye!.distance
    expect(actual.behaviorTagWrites().Seen).toBe(kind === 'presence' ? true : distance)
    for (let tick = 1; tick <= 22; tick++) {
      for (const [i, w] of worlds.entries()) {
        w.setGrabbedPose(ids[i]!, [tick === 22 ? 1 : 0, 1, 1 + tick * 0.02], [0, 0, 0, 1])
        if (tick === 21) w.setBehaviorInputTags({ Speed: 1, Lamp: true })
        w.step()
      }
      const frame = actual.frame()
      expect(frame.beamHits).toEqual(ref.frame().beamHits)
      expect(frame.beamHits!.p!.eye!.distance).toBeGreaterThan(distance)
      distance = frame.beamHits!.p!.eye!.distance
      expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
      expect(actual.behaviorTagWrites().Seen).toBe(kind === 'presence' ? tick < 22 : distance)
      expect(frame.lamps!.p!.ready).toBe(tick >= 21)
      expect(execution['callCount'], 'tick ' + tick).toBe(kind === 'presence' && tick <= 20 ? 0 : 1)
    }
    expect(actual.behaviorTagWrites().Travel).toBeGreaterThan(before)
  } finally { actual.dispose(); ref.dispose() }
})

it('wakes on a selected mark or color code and distinguishes an unknown color from a clear beam', async () => {
  const pkg = buildPackage(manifest, `definePart({
    lamps: ['ready'],
    params: {
      mark: { type: 'string', default: 'ok' },
      seen: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Accepted' },
      range: { type: 'number', default: 1.5 },
      palette: { type: 'color', list: true, default: '#ff0000' },
      code: { type: 'tag', dir: 'out', stType: 'INT', default: 'Code' },
    },
    components: [
      { kind: 'presence', beam: 'eye', rangeParam: 'range', markParam: 'mark', tagParam: 'seen' },
      { kind: 'color', beam: 'eye', rangeParam: 'range', tagParam: 'code',
        colorsParam: 'palette', toleranceParam: 'range', lamp: 'ready' },
    ],
  })`)
  const w = new SimWorld(await initContacts(), { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] })
  try {
    const id = w.spawnBoxAt(0, 1, 1, 0.1, 0.1, 0.1, 0, 1, [1, 0, 0])
    w.grabBody(id)
    const box = w['cargo'].boxes[0]!
    for (let i = 0; i < 8; i++) w.step()
    expect(w.behaviorTagWrites()).toEqual({ Accepted: false, Code: 1 })
    box.marks = { other: true }
    w.step()
    expect(w['parts']['callCount']).toBe(0)
    box.marks = { ok: true }
    w.step()
    expect(w.behaviorTagWrites().Accepted).toBe(true)
    box.color = [0, 0, 1]
    w.step()
    expect(w.behaviorTagWrites().Code).toBe(0)
    expect(w.frame().lamps!.p!.ready).toBe(true)
    w.setGrabbedPose(id, [0, 1, 1.8], [0, 0, 0, 1])
    w.step()
    expect(w.frame().beamHits!.p!.eye!.hit).toBe(true)
    expect(w.frame().lamps!.p!.ready).toBe(false)
    expect(w.behaviorTagWrites()).toEqual({ Accepted: false, Code: 0 })
  } finally { w.dispose() }
})

it('keeps independent motion slots through reversals, edits, handoff and a sleeping indicator wake', async () => {
  const pkg = buildPackage(manifest, station)
  let scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'other', type: 'part', packageId: pkg.id, position: [10, 1, 0], rotationY: 0, params: { up: '' } },
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const actual = new SimWorld(await initContacts(), scene)
  const ref = new SimWorld(await initContacts(), scene, { signalMode: 'reference' })
  try {
    for (const w of [actual, ref]) {
      w.spawnBoxAt(0, 2.2, 1, 0.2, 0.15, 0.2, 0, 5, [1, 0, 0])
      w.setBehaviorDrivenTags(['Up', 'Extend', 'Lamp'])
    }
    let hit = false, pulse = false
    let before = actual.frame()
    for (let i = 0; i < 200; i++) {
      if (i === 8) scene = { ...scene, parts: scene.parts.slice(1) }
      if (i === 14) scene = { ...scene, parts: scene.parts.map(p => ({ ...p, rotationY: 0.02 })) }
      for (const w of [actual, ref]) {
        if (i === 8 || i === 14) w.updateScene(scene)
        if (i === 31) w.setBehaviorDrivenTags(['Extend', 'Lamp'])
        if (i === 36) w.usePart('p')
        w.setBehaviorInputTags({ Up: i >= 2 && i < 12, Extend: i >= 2, Lamp: i >= 190, Speed: i < 70 ? 1 : -1 })
        w.step()
      }
      const bus = (actual as unknown as { bus: BehaviorBus }).bus
      expect(bus.plan.devices.count).toBe(scene.parts.length)
      const a = actual.frame(), b = ref.frame()
      expect([a.joints, a.lamps, a.values, a.tags], 'tick ' + i).toEqual([b.joints, b.lamps, b.values, b.tags])
      expect(a.conveyorSpeeds).toEqual(b.conveyorSpeeds)
      expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
      pulse ||= actual.behaviorTagWrites().Pulse === true
      // The indicator wakes the settled drive but does not change its readout.
      if (i === 190) expect(a.values!.p).toBe(before.values!.p)
      if (i === 12) {
        expect(a.joints!.p!.lift!).toBeLessThan(before.joints!.p!.lift!)
        expect(a.joints!.p!.slide!).toBeGreaterThan(before.joints!.p!.slide!)
      }
      hit ||= actual.behaviorTagWrites().Seen === true
      expect(a.lamps!.p!.ready).toBe(i >= 190)
      before = a
    }
    expect(hit).toBe(true)
    expect(pulse).toBe(true)
    expect(before.values!.p!.rate).toBe(-1)
    expect(actual.behaviorTagWrites().Travel).toBeLessThan(0)
    expect(before.joints!.p).toEqual({ lift: 0.5, slide: 1 })
  } finally { actual.dispose(); ref.dispose() }
})

it('rejects conflicting motion, invalid bindings and unknown instructions', () => {
  for (const [from, to, error] of [
    ["joint: 'slide'", "joint: 'lift'", /Multiple actuators/],
    ["joint: 'slide'", "joint: 'typo'", /declared in joints/],
    ['travelSeconds: 0.5', 'travelSeconds: 0', /positive travelSeconds/],
    ['stroke: 1', 'stroke: Infinity', /Invalid stroke/],
    ["joint: 'lift'", "joint: 'lift', positionTagParam: 'command'", /REAL output/],
    ["joint: 'lift'", "joint: 'lift', positionTagParam: 'seen'", /REAL output/],
    ["joint: 'lift'", "joint: 'lift', positionTagParam: 'typo'", /tag parameter/],
    ["tagParam: 'lamp'", "tagParam: 'seen'", /BOOL input/],
    ["kind: 'indicator'", "kind: 'constructor'", /Unknown component/],
    ["kind: 'surfaceDrive'", "kind: 'surfaceDrive', runTag: 'up'", /Unknown surfaceDrive field 'runTag'/],
    ["kind: 'indicator'", "kind: 'indicator', whenExtened: 'lift'", /Unknown indicator field 'whenExtened'/],
    ['stroke: 1', "stroke: { endParam: 'rate', startOffest: 0.1 }", /Unknown stroke field 'startOffest'/],
    ["kind: 'indicator'", "kind: 'surfaceDrive'", /Only one surfaceDrive/],
    ["kind: 'surfaceDrive'", "kind: 'encoder'", /preceding surfaceDrive/],
    ["kind: 'indicator'", "kind: 'encoder'", /one encoder/],
    ["pitchParam: 'pitch'", "pitchUnit: 'in'", /pitchParam/],
    ["distanceTagParam: 'metres'", "distanceTagParam: 'pulse'", /REAL output/],
  ] as const) expect(() => buildPackage(manifest, station.replace(from, to))).toThrow(error)
})

it('batches a custom drive with renamed parameters and counts signed travel while settled', async () => {
  const pkg = buildPackage({
    id: 'test.belt', name: 'Belt',
    geometry: { kind: 'rig', joints: [], links: [
      { name: 'deck', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true },
    ] },
  }, `definePart({
    params: {
      rate: { type: 'number', default: -0.6 },
      odometer: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Distance' },
      edge: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Pulse' },
      interval: { type: 'number', default: 0.05 },
    },
    components: [
      { kind: 'surfaceDrive', speedParam: 'rate' },
      { kind: 'encoder', distanceTagParam: 'odometer', pulseTagParam: 'edge', pitchParam: 'interval' },
    ],
  })`)
  const world = new SimWorld(await initContacts(), { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'belt', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }, { hz: 60 })
  try {
    const bus = (world as unknown as { bus: BehaviorBus }).bus
    for (let i = 1; i <= 60; i++) {
      world.step()
      expect(bus.plan.driveCount).toBe(1)
      expect(bus.schedule.counterOnly(0)).toBe(true)
      expect(world.frame().values!.belt).toEqual({ rate: -0.6 })
      expect(world.behaviorTagWrites().Distance).toBeCloseTo(-0.01 * i, 10)
      expect(world.behaviorTagWrites().Pulse).toBe(i % 5 === 0)
    }
  } finally { world.dispose() }
})

it('publishes a gate, transfer, color sensor and curtain together under custom names', async () => {
  const source = station.slice(0, station.indexOf('  components:')).replace("lamps: ['ready']", "lamps: ['ready', 'go', 'halt', 'mute']")
    .replace('  params: {', `  params: {
      open: { type: 'boolean', default: true },
      palette: { type: 'color', list: true, default: '#ff0000,#ff0000' },
      result: { type: 'tag', dir: 'out', stType: 'INT', default: 'Color' },
      clear: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Clear' },`) + `
  components: [
    { kind: 'gate', joint: 'slide', tagParam: 'seen', activeParam: 'open', angleParam: 'range', speedParam: 'rate' },
    { kind: 'transfer', joint: 'lift', tagParam: 'up', activeParam: 'hand', stroke: 0.1,
      timeParam: 'ramp', speedParam: 'rate', setpointTagParam: 'command' },
    { kind: 'color', beam: 'eye', rangeParam: 'range', tagParam: 'result',
      colorsParam: 'palette', toleranceParam: 'range', lamp: 'ready' },
    { kind: 'curtain', beam: 'eye', rangeParam: 'range', tagParam: 'clear', mutingTagParam: 'lamp',
      clearLamp: 'go', stopLamp: 'halt', mutingLamp: 'mute' },
  ],
})`
  const rig = structuredClone(manifest)
  if (rig.geometry.kind !== 'rig') throw Error('Expected a rig')
  for (const name of ['go', 'halt', 'mute']) {
    rig.geometry.links.push({ name, shape: { kind: 'frame' }, offset: [0, 0, 0], lamps: [{ name, emissive: [1, 0, 0] }] })
  }
  const pkg = buildPackage(rig, source)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const actual = new SimWorld(await initContacts(), scene)
  const ref = new SimWorld(await initContacts(), scene, { signalMode: 'reference' })
  try {
    for (const w of [actual, ref]) {
      w.setBehaviorDrivenTags(['Up', 'Lamp', 'Clear'])
      w.setBehaviorInputTags({ Speed: 0.5, Up: true, Lamp: true, Clear: false })
      w.step()
    }
    expect((actual as unknown as { bus: BehaviorBus }).bus.plan.devices.count).toBe(1)
    const first = actual.frame()
    expect(first.values!.p).toEqual({ open: true, hand: true, rate: 0.5 })
    expect(first.lamps!.p).toEqual({ ready: false, go: false, halt: true, mute: true })
    expect(actual.behaviorTagWrites()).toEqual({ Seen: true, Color: 0, Clear: false })
    for (const w of [actual, ref]) {
      w.setBehaviorInputTags({ Speed: -1, Up: false, Lamp: false, Clear: true })
      w.step()
    }
    const next = actual.frame()
    expect(next.values).toEqual(ref.frame().values)
    expect(next.joints).toEqual(ref.frame().joints)
    expect(next.lamps).toEqual(ref.frame().lamps)
    expect(actual.behaviorTagWrites()).toEqual(ref.behaviorTagWrites())
    expect(first.values!.p!.rate).toBe(0.5)
    expect(first.lamps!.p!.mute).toBe(true)
  } finally { actual.dispose(); ref.dispose() }
})

it('samples only changed rows and binds only added components during a live edit', async () => {
  const pkg = buildPackage(manifest, station)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const w = new SimWorld(await initContacts(), scene)
  try {
    const bus = (w as unknown as { bus: BehaviorBus }).bus
    const schedule = bus.plan.devices.schedule
    const attached: string[] = []
    const add = schedule.attach.bind(schedule)
    Object.defineProperty(schedule, 'attach', { value(row: number, b: Parameters<typeof add>[1]) {
      attached.push(b.partId!)
      add(row, b)
    } })
    w.setBehaviorDrivenTags(['Up', 'Extend', 'Lamp', 'Speed'])
    const tags = { Up: false, Extend: false, Lamp: false, Speed: 0 }
    w.setBehaviorInputTags({ ...tags })
    for (let i = 0; i < 4; i++) w.step()
    expect(attached).toEqual(Array(5).fill('p'))
    attached.length = 0
    const image = bus.inputs!.image
    const read = image.numeric.bind(image)
    const reads: string[] = []
    Object.defineProperty(image, 'numeric', { value(slot: number) {
      reads.push(image.names[slot]!)
      return read(slot)
    } })
    tags.Lamp = true
    w.setBehaviorInputTags({ ...tags })
    w.step()
    expect(w.frame().lamps!.p!.ready).toBe(true)
    expect(reads).toEqual(['Lamp'])
    reads.length = 0
    tags.Up = true
    w.setBehaviorInputTags({ ...tags })
    w.step()
    const start = w.frame().joints!.p!.lift!
    // The actuator batch reads the bound slot in the physics heap.
    expect(reads).toEqual([])
    expect(start).toBeGreaterThan(0)
    reads.length = 0
    w.step()
    expect(reads).toEqual([])
    expect(w.frame().joints!.p!.lift).toBeCloseTo(start * 2)
    const p = scene.parts[0]!
    w.updateScene({ ...scene, parts: [p, { ...p, id: 'q', position: [8, 1, 0] }] })
    w.step()
    expect(attached).toEqual(Array(5).fill('q'))
    expect(w.frame().joints!.p!.lift).toBeCloseTo(start * 3)
    reads.length = 0
    w.setBehaviorInputTags({ ...tags, Extend: true })
    w.step()
    expect(reads).toEqual([])
    expect(w.frame().joints!.p!.slide).toBeGreaterThan(0)
    expect(w.frame().joints!.q!.slide).toBe(w.frame().joints!.p!.slide)
    attached.length = 0
    w.updateScene(scene)
    w.step()
    expect(attached).toEqual([])
    expect(w.frame().joints!.p!.lift).toBeCloseTo(start * 5)
    expect(w.frame().lamps!.p!.ready).toBe(true)
  } finally { w.dispose() }
})

it('grows the native stroke queue during travel and rebinds reordered PLC slots', async () => {
  const pkg = buildPackage(manifest, station)
  const parts = Array.from({ length: 20 }, (_, i) => ({
    id: 'p' + i, type: 'part' as const, packageId: pkg.id, position: [i * 5, 1, 0] as [number, number, number], rotationY: 0, params: {},
  }))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts }
  const w = new SimWorld(await initContacts(), { ...scene, parts: parts.slice(0, 1) })
  try {
    w.setBehaviorDrivenTags(['Up', 'Extend'])
    w.setBehaviorInputTags({ Up: false, Extend: false })
    w.step()
    w.setBehaviorInputTags({ Up: true, Extend: false })
    w.step()
    const first = w.frame().joints!.p0!.lift!
    expect(first).toBeGreaterThan(0)
    w.updateScene(scene)
    w.step()
    expect(w.frame().joints!.p0!.lift).toBeCloseTo(first * 2)
    w.setBehaviorDrivenTags(['Extend', 'Up'])
    w.setBehaviorInputTags({ Extend: true, Up: false })
    w.step()
    const frame = w.frame()
    expect(frame.joints!.p0!.lift).toBeCloseTo(first)
    expect(frame.joints!.p19!.slide).toBeGreaterThan(0)
    expect(frame.joints!.p19!.slide).toBe(frame.joints!.p0!.slide)
  } finally { w.dispose() }
})

it('rewires a parked station without waking its neighbours or replacing their motion and sensor bindings', async () => {
  const pkg = buildPackage(manifest, station)
  const parts = Array.from({ length: 3 }, (_, i) => ({
    id: 'p' + i, type: 'part' as const, packageId: pkg.id, position: [i * 8, 1, 0] as [number, number, number],
    rotationY: 0, params: { up: 'Up', lamp: 'Lamp', seen: 'Seen' + i },
  }))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts }
  const w = new SimWorld(await initContacts(), scene)
  try {
    const bus = w['bus'], commands = ['Up', 'Other', 'Lamp', 'Speed']
    w.setBehaviorDrivenTags(commands)
    w.setBehaviorInputTags({ Up: false, Other: true, Lamp: false, Speed: 0, Link: true })
    for (let i = 0; i < 6; i++) w.step()
    const stations = bus.partIndex(), beams = bus.beamReaders()
    const image = bus.inputs!.image, feedback = bus.outputSignals()!
    const motion = bus.plan.devices.schedule.positions
    expect(bus.schedule.next(0)).toBeGreaterThanOrEqual(3)
    bus.drainFrameChanges()
    const edit = (tag: string) => w.updateScene({ ...scene, parts: parts.map((p, i) =>
      i === 1 ? { ...p, params: { ...p.params, up: tag, lamp: tag } } : p) })
    edit('Lamp')
    edit('Other')
    w.setBehaviorDrivenTags([...commands, 'Up'])
    expect(bus.schedule.next(0)).toBe(1)
    expect(bus.schedule.next(2)).toBeGreaterThanOrEqual(3)
    w.step()
    expect(bus.partIndex()).toBe(stations)
    expect(bus.beamReaders()).toBe(beams)
    expect(bus.inputs!.image).toBe(image)
    expect(bus.outputSignals()).toBe(feedback)
    expect(bus.plan.devices.schedule.positions).toBe(motion)
    expect([...bus.drainFrameChanges()!.commands]).toEqual(['p1'])
    const frame = w.frame()
    expect(frame.lamps!.p1!.ready).toBe(true)
    const lift = frame.joints!.p1!.lift!
    expect(lift).toBeGreaterThan(0)
    expect(lift).toBeLessThan(0.5)
    expect(frame.joints!.p0!.lift).toBe(0)
    w.setBehaviorInputTags({ Up: true, Other: false, Lamp: true, Speed: 0, Link: true })
    w.step()
    expect(w.frame().joints!.p1!.lift).toBeCloseTo(0)
    expect(w.frame().lamps!.p1!.ready).toBe(false)
    expect(w.frame().joints!.p0!.lift).toBeCloseTo(lift)
    expect(w.frame().joints!.p2!.lift).toBeCloseTo(lift)
  } finally { w.dispose() }
})

it('adds and removes feedback on a live station without resetting motion, including after a checkpoint', async () => {
  const contacts = await initContacts()
  const original = station.replace('params: {', `params: {
    height: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Height' },`)
  const pkg = buildPackage(manifest, original)
  const feedback = buildPackage(manifest, original.replace("joint: 'lift'", "joint: 'lift', positionTagParam: 'height'"))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const engine = new SimulationEngine(contacts, scene, { recordInputs: true, hz: 60 })
  try {
    engine.input({ type: 'setDrivenTags', tags: ['Up'] })
    engine.input({ type: 'setTags', tags: { Up: false } })
    engine.step()
    engine.input({ type: 'setTags', tags: { Up: true } })
    engine.step()
    expect(engine.world.behaviorTagWrites().Height).toBeUndefined()
    engine.input({ type: 'reloadPackage', pkg: feedback })
    engine.step()
    expect(engine.world.behaviorTagWrites().Height).toBeCloseTo(2 / 30)
    const point = engine.nativeCheckpoint()!
    const copy = point.restore()
    const replay = resumeCheckpoint(contacts, engine.checkpoint())
    try {
      for (const run of [engine, copy, replay]) {
        for (let i = 0; i < 20; i++) {
          run.step()
          expect(run.world.behaviorTagWrites().Height).toBe(run.world.frame().joints!.p!.lift)
          expect(run.world.behaviorTagWrites().Seen).toBe(false)
        }
        expect(run.world.behaviorTagWrites().Height).toBe(0.5)
        run.input({ type: 'reloadPackage', pkg })
        run.step()
        expect(run.world.behaviorTagWrites().Height).toBeUndefined()
        expect(run.world.frame().joints!.p!.lift).toBe(0.5)
      }
    } finally { replay.dispose(); copy.dispose(); point.dispose() }
  } finally { engine.dispose() }
})

it('resumes a moving station with the same encoder phase and can branch at a paused input', async () => {
  const contacts = await initContacts()
  const pkg = buildPackage(manifest, station)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const engine = new SimulationEngine(contacts, scene, { recordInputs: true, hz: 60 })
  const command = (Up: boolean) => ({ type: 'setTags' as const, tags: { Speed: 1, Up } })
  try {
    engine.input({ type: 'setDrivenTags', tags: ['Speed', 'Up'] })
    engine.input(command(false))
    engine.step()
    engine.input(command(true))
    for (let i = 0; i < 7; i++) engine.step()
    engine.input(command(false))
    const checkpoint = engine.checkpoint()
    expect(checkpoint.components).toContain('jointActuator')
    expect(checkpoint.components).toContain('since')
    const point = engine.nativeCheckpoint()!
    expect(point).not.toBeNull()
    const copy = point.restore()
    const branch = resumeCheckpoint(contacts, structuredClone(checkpoint))
    try {
      for (let i = 0; i < 65; i++) {
        engine.step()
        branch.step()
        copy.step()
        expect(copy.world.componentState()).toBe(engine.world.componentState())
        expect(copy.world.stateHash()).toBe(engine.world.stateHash())
        expect(copy.world.behaviorTagWrites()).toEqual(engine.world.behaviorTagWrites())
        expect(branch.world.componentState()).toBe(engine.world.componentState())
        expect(branch.world.stateHash()).toBe(engine.world.stateHash())
        expect(branch.world.drainFlowFacts()).toEqual(engine.world.drainFlowFacts())
      }
      expect(branch.readRun()).toEqual(engine.readRun())
      expect(copy.readRun()).toEqual(engine.readRun())
      branch.input(command(true))
      branch.step()
      engine.step()
      expect(branch.world.frame().joints!.p!.lift).toBeGreaterThan(engine.world.frame().joints!.p!.lift!)
      expect(checkpoint.log.end).toBe(8)
      const again = point.restore()
      try { expect(again.checkpoint()).toEqual(checkpoint) } finally { again.dispose() }
    } finally { point.dispose(); copy.dispose(); branch.dispose() }
    expect(() => resumeCheckpoint(contacts, { ...checkpoint, components: '[]' })).toThrow(/component mismatch/)
  } finally { engine.dispose() }
})

it('copies a hot edit with recycled component rows and independently moving ramps', async () => {
  const contacts = await initContacts()
  const initial = buildPackage(manifest, station)
  const other = buildPackage({ ...manifest, id: 'test.neighbor' }, station)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [initial, other], parts:
    [initial, other, initial].map(({ id }, i) => ({
      id: 'p' + i, type: 'part', packageId: id, position: [i * 6, 1, 0], rotationY: 0, params: {},
    })),
  }
  const run = new SimulationEngine(contacts, scene, { hz: 60, recordInputs: true })
  try {
    run.input({ type: 'setDrivenTags', tags: ['Up', 'Extend', 'Speed', 'Lamp'] })
    run.input({ type: 'setTags', tags: { Up: false, Extend: false, Speed: 0, Lamp: false } })
    run.step()
    run.input({ type: 'setTags', tags: { Up: true, Extend: true, Speed: 1, Lamp: false } })
    for (let i = 0; i < 4; i++) run.step()
    const rigs = run.world.contactRigs.slice()
    const handles = rigs.map(rig => rig.rec.handle)
    const original = run.world.frame().joints!.p0!.lift!
    const changed = station.replace('travelSeconds: 0.25', 'travelSeconds: 0.5')
      .replace("lamp: 'ready', tagParam: 'lamp'", "lamp: 'ready', tagParam: 'up'")
    const fast = buildPackage(manifest, changed.replace(", accelTimeParam: 'ramp'", ''))
    run.input({ type: 'reloadPackage', pkg: { id: fast.id, behavior: fast.behavior, sdk: fast.sdk } })
    run.step()
    const frame = run.world.frame()
    expect(frame.joints!.p0!.lift).toBeCloseTo(original * 1.125)
    expect(frame.joints!.p1!.lift).toBeCloseTo(original * 1.25)
    expect(frame.lamps!.p0!.ready).toBe(true)
    expect(frame.lamps!.p1!.ready).toBe(false)
    expect(frame.lamps!.p2!.ready).toBe(true)
    for (const [i, rig] of rigs.entries()) {
      expect(run.world.contactRigs[i]).toBe(rig)
      expect(rig.rec.handle === handles[i]).toBe(i === 1)
    }
    // Matching drive settings again must not merge ramps with different speeds.
    run.input({ type: 'reloadPackage', pkg: buildPackage(manifest, changed) })
    run.step()
    const values = run.world.frame().values!
    expect(values.p0!.rate).not.toBe(values.p1!.rate)
    const log = run.readRun()!
    expect(log.scene.packages![0]).toEqual(initial)
    const last = inputPage(log, 0).inputs.at(-1)
    expect(last && 'details' in last && last.details).toEqual({ packageId: initial.id })
    const point = run.nativeCheckpoint(reason => { throw Error(JSON.stringify(reason)) })!
    try {
      const branch = point.restore()
      const replay = resumeCheckpoint(contacts, run.checkpoint())
      try {
        expect(branch.readRun()).toEqual(log)
        for (let tick = 0; tick < 60; tick++) {
          for (const r of [run, branch, replay]) {
            if (tick === 8) r.input({ type: 'setTags', tags: { Up: false, Speed: -1, Lamp: true } })
            r.step()
          }
          for (const r of [branch, replay]) {
            expect(r.world.stateHash()).toBe(run.world.stateHash())
            expect(r.world.componentState()).toBe(run.world.componentState())
          }
        }
      } finally { replay.dispose(); branch.dispose() }
    } finally { point.dispose() }
    const structural = buildPackage(manifest, station.replace('default: 0.3', 'default: 0.9'))
    run.input({ type: 'reloadPackage', pkg: structural })
    run.step()
    const fallback = saveProjectRun(run, contactFactory(contacts))
    expect(fallback.method).toBe('replay')
    expect(fallback.fallback).toEqual({ reason: 'input', input: 'reloadPackage' })
    fallback.restore().dispose()
  } finally { run.dispose() }
})

it('patches one instruction mid-stroke, preserves travel and resets an incompatible joint', async () => {
  const pkg = buildPackage(manifest, station)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const w = new SimWorld(await initContacts(), scene)
  try {
    w.setBehaviorDrivenTags(['Up', 'Extend', 'Lamp', 'Speed'])
    w.setBehaviorInputTags({ Up: false, Extend: false, Lamp: true, Speed: 0 })
    w.step()
    w.setBehaviorInputTags({ Up: true, Extend: true, Lamp: true, Speed: 1 })
    for (let i = 0; i < 4; i++) w.step()
    const first = w.frame().joints!.p!
    const travel = w.behaviorTagWrites().Travel as number
    const schedule = w['bus'].plan.devices.schedule
    const add = schedule.attach.bind(schedule)
    let added = 0
    Object.defineProperty(schedule, 'attach', { value(row: number, b: Parameters<typeof add>[1]) {
      added++
      add(row, b)
    } })
    const original = w['partGroups'].get('p')!
    const body = original.bodies[0]!
    expect(body).toBeDefined()
    const slower = station.replace('travelSeconds: 0.25', 'travelSeconds: 0.5')
    w.updateScene({ ...scene, packages: [buildPackage(manifest, slower)] }, true)
    w.step()
    expect(added).toBe(1)
    expect(w['partGroups'].get('p')).toBe(original)
    expect(original.bodies[0]).toBe(body)
    expect(w.frame().joints!.p!.lift).toBeCloseTo(first.lift! * 1.125, 6)
    expect(w.frame().joints!.p!.slide).toBeCloseTo(first.slide! * 1.25, 6)
    expect(w.frame().lamps!.p!.ready).toBe(true)
    expect(w.behaviorTagWrites().Travel).toBeCloseTo(travel * 1.5, 6)
    w.updateScene({ ...scene, packages: [buildPackage(manifest, slower.replace('stroke: 0.5', 'stroke: 0.2'))] }, true)
    w.step()
    expect(added).toBe(2)
    expect(w.frame().joints!.p!.lift).toBeCloseTo(0.2, 6)
    expect(w.frame().joints!.p!.slide).toBeCloseTo(first.slide! * 1.5, 6)
    w.updateScene({ ...scene, parts: [] })
    w.updateScene(scene, true)
    w.step()
    expect(w.frame().joints!.p!.slide).toBeCloseTo(1, 6)
  } finally { w.dispose() }
})

it('shares one queued ramp between a belt and a station until a live wiring edit', async () => {
  const mixed = buildPackage(manifest, station)
  const drive = station.slice(0, station.indexOf("    { kind: 'encoder'")) + '  ], })'
  const belt = buildPackage({
    id: 'test.belt', name: 'Belt',
    geometry: { kind: 'rig', joints: [], links: [
      { name: 'belt', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true },
    ] },
  }, drive.replace("joints: ['lift', 'slide'], lamps: ['ready'],", ''))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [belt, mixed], parts: [
    { id: 'b', type: 'part', packageId: belt.id, position: [0, 1, 0], rotationY: 0, params: {} },
    { id: 'p', type: 'part', packageId: mixed.id, position: [5, 1, 0], rotationY: 0, params: {} },
  ] }
  const w = new SimWorld(await initContacts(), scene)
  try {
    w.setBehaviorDrivenTags(['Speed', 'Other'])
    w.setBehaviorInputTags({ Speed: 1, Other: -1 })
    for (let tick = 0; tick < 4; tick++) w.step()
    const batch = w['bus'].plan.drives!
    expect(batch.pending).toBe(1)
    expect(batch.ir.ramp[0]).toBe(batch.ir.ramp[1])
    const speed = w.frame().values!.b!.rate as number
    expect(speed).toBeGreaterThan(0)
    expect(w.frame().values!.p!.rate).toBe(speed)
    w.updateScene({ ...scene, parts: scene.parts.map(p => p.type === 'part' && p.id === 'p' ? { ...p, params: { command: 'Other' } } : p) })
    w.step()
    expect(batch.pending).toBe(2)
    expect(w.frame().values!.b!.rate).toBeGreaterThan(speed)
    expect(w.frame().values!.p!.rate).toBeCloseTo(speed * 0.75, 6)
    for (let tick = 0; tick < 100; tick++) w.step()
    expect(batch.pending).toBe(0)
    expect(w.frame().values!.b!.rate).toBe(1)
    expect(w.frame().values!.p!.rate).toBe(-1)
  } finally { w.dispose() }
})

it('keeps speed and pulse progress when an edit switches between drive and mixed execution', async () => {
  const belt = station.slice(0, station.indexOf("    { kind: 'jointActuator'")) + '  ], })'
  const deck: PackageManifest = { ...manifest, geometry: { kind: 'rig', joints: [], links: [
    { name: 'belt', shape: { kind: 'box', size: [4, 0.1, 1] }, offset: [0, -0.25, 1], conveys: true,
      lamps: [{ name: 'ready', emissive: [1, 0, 0] }] },
  ] } }
  const source = belt.replace("joints: ['lift', 'slide'], ", '')
  const pkg = buildPackage(deck, source)
  const mixed = buildPackage(deck, source.replace('  ], })', "    { kind: 'indicator', lamp: 'ready', tagParam: 'lamp' }, ], })"))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
  const w = new SimWorld(await initContacts(), scene)
  const control = new SimWorld(await initContacts(), scene)
  try {
    for (const world of [w, control]) {
      world.setBehaviorDrivenTags(['Speed'])
      world.setBehaviorInputTags({ Speed: 1 })
    }
    const original = w['partGroups'].get('p')!
    for (let tick = 0; tick < 20; tick++) {
      if (tick === 4) w.updateScene({ ...scene, packages: [mixed] }, true)
      if (tick === 9) w.updateScene(scene, true)
      w.step()
      control.step()
      expect(w['partGroups'].get('p')).toBe(original)
      expect(w['bus'].plan.driveCount).toBe(tick >= 4 && tick < 9 ? 0 : 1)
      expect(w.frame().values!.p!.rate).toEqual(control.frame().values!.p!.rate)
      expect(w.behaviorTagWrites().Travel).toEqual(control.behaviorTagWrites().Travel)
      expect(w.behaviorTagWrites().Pulse).toEqual(control.behaviorTagWrites().Pulse)
    }
  } finally { w.dispose(); control.dispose() }
})

it('retains rig bodies for wiring and replaces them on size or pose changes', async () => {
  const pkg = buildPackage(manifest, station)
  const part = { id: 'p', type: 'part' as const, packageId: pkg.id, position: [0, 1, 0] as [number, number, number], rotationY: 0, params: {} }
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [part] }
  const w = new SimWorld(await initContacts(), scene)
  try {
    w.setBehaviorDrivenTags(['Up', 'Other', 'Lamp'])
    w.setBehaviorInputTags({ Up: false, Other: true, Lamp: true })
    w.step()
    const group = () => w['partGroups'].get('p')!
    const original = group()
    const body = original.bodies[0]!
    const record = original.behaviors![0]!
    expect(w.frame().joints!.p!.lift).toBe(0)
    const wired = { ...part, params: { up: 'Other', seen: 'Detected' } }
    w.updateScene({ ...scene, parts: [wired] })
    w.step()
    expect(group()).toBe(original)
    expect(group().bodies[0]).toBe(body)
    expect(group().behaviors![0]).toBe(record)
    expect(w.frame().joints!.p!.lift).toBeGreaterThan(0)
    expect(w.behaviorTagWrites()).toHaveProperty('Detected')
    expect(w.behaviorTagWrites()).not.toHaveProperty('Seen')
    const resized = { ...wired, params: { ...wired.params, scale: 2 } }
    w.updateScene({ ...scene, parts: [resized] })
    w.step()
    const bigger = group()
    expect(bigger).not.toBe(original)
    w.updateScene({ ...scene, parts: [{ ...resized, rotationX: 0.5 }] })
    w.step()
    expect(group()).not.toBe(bigger)
  } finally { w.dispose() }
})
