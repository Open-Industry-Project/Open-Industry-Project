import { writeFileSync } from 'node:fs'
import initContacts from '../../src/sim/contactModule'
import { expect, it } from 'vitest'
import { LiveFrameDecoder } from '../../src/core/live/liveFrameWire'
import { registerPackage } from '../../src/core/parts/partRegistry'
import { TraceRecorder, type TestSpec } from '../../src/core/project/projectTest'
import { toSimRate } from '../../src/core/types'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { beltEngine } from '../../src/sim/beltEngine'
import { projectSpec } from '../../src/sim/beltProject'
import { factoryPlan } from '../../src/sim/factoryPhysics'
import { projectPhysics } from '../../src/sim/projectPhysics'
import { resumeCheckpoint } from '../../src/sim/reproduce'
import { startProject } from '../../src/sim/projectRuntime'
import { EngineRecording } from '../../src/sim/engineRecording'
import { replayRecording } from '../../src/sim/replayRecording'
import { SimulationEngine } from '../../src/sim/engine'
import { guidedLayout } from '../../src/sim/guidedLayout'
import { GUIDED_SETTLED, guidedKernel, guidedProject, GuidedSolver } from '../../src/sim/guidedPhysics'
import { runProjectTestWithEngine, type ProjectTestFactory } from '../../src/sim/projectTestRunner'
import { commonTrialStep, projectTrials } from '../../src/sim/projectTrials'
import { loadProject } from '../bench-sim/loadProject'
import { compareNative } from './native'

const catalog = bundledPackagesFromData()
const project = await loadProject('examples/projects/jam-detect', catalog)
const spec = projectSpec(project)
const hz = toSimRate(project.simHz)
const contacts = await initContacts()
const reference: ProjectTestFactory = (scene, settings) => new SimulationEngine(contacts, scene, settings)
const guided = guidedProject(project)

const jamTest = project.tests!.find(t => t.faults?.some(f => f.kind === 'jam'))!
const delayed = { ...project, stProgram: project.stProgram!.replace('PT := T#2s', 'PT := T#8s') }

it('uses one clock and body registry for Play, a grab, a checkpoint and replay', async () => {
  const physicsPlan = factoryPlan(project)
  expect(physicsPlan).toBeDefined()
  const run = startProject((scene, settings) => new SimulationEngine(contacts, scene, { ...settings, physicsPlan }), project, true)
  try {
    run.input({ type: 'forceTag', name: 'Start', value: true })
    for (let i = 0; i < 3 * hz; i++) run.step()
    expect(run.world.bodyStats().rustSteps).toBe(3 * hz)
    const before = run.world.frame()
    expect(before.count).toBe(2)
    const id = before.ids[0]!, x = before.positions[0]!
    expect(run.world.cargoVelocities().velocities[0]).toBeCloseTo(1, 5)
    const copy = resumeCheckpoint(contacts, run.checkpoint())
    try {
      for (let i = 0; i < hz; i++) copy.step()
      expect(copy.world.bodyStats().rustSteps).toBe(4 * hz)
      expect(copy.world.stepCount).toBe(4 * hz)
    } finally { copy.dispose() }
    run.input({ type: 'grabBody', bodyId: id })
    expect(run.world.frame().positions[0]).toEqual(x)
    run.input({ type: 'setGrabbedPose', bodyId: id, position: [x, 1.5, 0], quat: [0, 0, 0, 1] })
    run.step()
    run.input({ type: 'releaseBody', bodyId: id })
    for (let i = 0; i < hz; i++) run.step()
    expect(run.world.bodyStats().rustSteps).toBe(3 * hz)
    const after = run.world.frame()
    expect(after.ids[0]).toBe(id)
    expect(after.positions[1]).toBeLessThan(1.5)
    expect(await replayRecording(run.readRun()!, async () => contacts)).toMatchObject({
      physics: 'industrial', verified: true, checked: 4,
    })
  } finally { run.dispose() }
})

it('runs saved tests with the same Rust step as Play and tags contact recordings explicitly', async () => {
  const compile = await projectPhysics(async () => contacts)
  const create = compile(project)
  for (const test of project.tests!) {
    const automatic = observe(create, test)
    const rust = observe(guided, test)
    expect(automatic.result.ok).toBe(true)
    expect(automatic.frames).toEqual(rust.frames)
    expect(automatic.signals).toEqual(rust.signals)
  }
  const baseline = (await projectPhysics(async () => contacts, 'rust'))(project)
  const old = startProject(baseline, project, true)
  try {
    old.step()
    const log = old.readRun()!
    expect(log.physics).toBe('rust')
    expect(await replayRecording(log, async () => contacts)).toMatchObject({ physics: 'rust', verified: true })
    await expect(replayRecording({ ...log, physics: undefined })).rejects.toThrow('Recording is missing its physics solver')
  } finally { old.dispose() }
})

it('records a guided line, a pulse between frames and exact replay state without loading Contacts', async () => {
  const engine = startProject(guided, project, true)
  const noContacts = async () => { throw Error('Unexpected Contacts load') }
  try {
    const capture = new EngineRecording(engine)
    engine.input({ type: 'forceTag', name: 'Start', value: true })
    const every = hz / 2
    let hitAt: number | undefined
    for (let i = 0; i < 8 * hz; i++) {
      if (i === hz + 2 || i === hz + 4) engine.input({ type: 'forceTag', name: 'Stop', value: i === hz + 2 })
      engine.step()
      if ((i + 1) % every === 0) capture.sample()
      if (hitAt === undefined && engine.world.behaviorTagWrites().Eye) hitAt = (i + 1) / hz
    }
    expect(hitAt).toBeDefined()
    const [header, ...packets] = capture.file('test', true)
    const data = JSON.parse(new TextDecoder().decode(header))
    expect(data.replay.log.physics).toBe('guided')
    expect(data.tags.changes.filter(([, key]: [number, string]) => key === 'BeltRun').map(([, , v]: unknown[]) => v)).toEqual([false, true])
    expect(data.tags.changes).toContainEqual([Math.round(hitAt! * hz - 1) / hz, 'Eye', true, 'eye'])
    const decoder = new LiveFrameDecoder()
    for (const packet of packets) expect(decoder.apply(packet)).toBe('applied')
    const frame = decoder.frame()
    expect(frame.tags).toEqual(engine.world.frame().tags)
    expect(frame.count).toBeGreaterThan(0)
    const log = data.replay.log
    expect(await replayRecording(log, noContacts)).toMatchObject({ physics: 'guided', verified: true, checked: 8 })
    const probe = { times: [hitAt!], include: { plc: true, cargo: true, parts: true }, parts: ['eye', 'belt'], variables: ['BeltRun'] }
    const replay = await replayRecording(log, noContacts, probe)
    expect(replay).toMatchObject({ physics: 'guided', states: [{
      verified: true, plc: { variables: { BeltRun: true } },
      parts: { eye: { tags: { Eye: true }, beams: { lens: { hit: true } } }, belt: { speed: 1 } },
      cargo: { bodies: expect.arrayContaining([expect.objectContaining({ velocity: [1, 0, 0], touching: expect.arrayContaining(['belt']) })]) },
    }] })
    const changed = structuredClone(log)
    changed.checks[0].world ^= 1
    expect(await replayRecording(changed, noContacts)).toMatchObject({ verified: false, mismatch: 'world', step: hz })
    await expect(replayRecording({ ...log, physics: 'unsupported' }, noContacts)).rejects.toThrow(/physics/)
  } finally {
    engine.dispose()
  }
})

it('branches a live jam before a reset with the same observations as independent runs', () => {
  const base: TestSpec = {
    ...jamTest,
    checks: [...jamTest.checks, {
      at: 10, probe: { passed: { zone: { min: [0.47, 0.7, -0.6], max: [0.51, 1.9, 0.66] } } }, min: 1,
    }],
  }
  let builds = 0
  const build: ProjectTestFactory = (scene, settings) => {
    builds++
    return guided(scene, settings)
  }
  const options = { cargo: [3, 8, 8 + 1 / hz, 13], trace: ['Eye', 'JamAlarm', 'BeltRun', 'Reset'] }
  const separate = projectTrials(guided, project, base, { ...options, kept: new Map() })
  const variants: TestSpec[] = [
    base,
    { ...base, name: 'delayed reset', inputs: [...base.inputs!, { at: 8, tag: 'Reset', value: false }] },
    { ...base, name: 'forced belt', actions: [{ at: 8, type: 'setForces', forces: { BeltRun: false } }] },
    base,
    { ...base, inputs: [...base.inputs!, { at: 7, tag: 'Start', value: false }] },
  ]
  const step = commonTrialStep(variants.slice(0, -1), hz)
  expect(step).toBe(8 * hz)
  expect(commonTrialStep(variants, hz)).toBe(7 * hz)
  const branch = projectTrials(build, project, base, { ...options, step, kept: new Map() })
  function sample(run: typeof branch, spec: TestSpec) {
    let final
    const result = run(spec, ({ world, controller }) => {
      final = [world.stateHash(), controller!.stateHash(), world.measurements()]
    })
    return { final, result }
  }
  for (const test of variants) expect(sample(branch, test)).toEqual(sample(separate, test))
  // The intervention before the branch needs its own world from step zero.
  expect(builds).toBe(2)
})

for (const earlyEye of [true, false]) {
  it('shares the ramp, encoder, interlock and feed clock with Play when the eye runs ' + (earlyEye ? 'first' : 'last'), () => {
    const copy = structuredClone(project)
    for (const pkg of copy.packages!) registerPackage(pkg, true)
    const { parts, version } = copy.scene
    for (const p of parts) {
      if (p.type !== 'part') throw Error('Unexpected device')
      if (p.id === 'belt') Object.assign(p.params, { fpmUnits: earlyEye, runningTag: 'Moving', velocityTag: 'Hz',
        speedTag: 'Demand', speedFpmTag: 'Demand', encoderTag: 'Travel', pulseTag: 'Pulse' })
      if (p.id === 'infeed') Object.assign(p.params, { countTag: 'Released', conveyorId: 'belt',
        boxColor: '#3366cc', keepSpacing: true, release: earlyEye ? 'enable' : 'interval' })
      if (p.id === 'eye') {
        p.position[0] = 0.4
        p.position[1] = 1
        p.params.normallyClosed = true
      }
    }
    if (earlyEye) parts.unshift(parts.pop()!)
    const sample = (make: ProjectTestFactory) => {
      const engine = make({ parts, version }, { hz, flowFacts: false })
      const { world } = engine
      const samples = []
      try {
        world.setBehaviorDrivenTags(['BeltRun', 'Demand', 'Infeed'])
        for (let step = 0; step < 270; step++) {
          // The stop leaves the feed clear. The two solvers part an overlap differently.
          world.setBehaviorInputTags({ BeltRun: step >= 5 && (step < 167 || step >= 196), Infeed: step < 76 || step >= 104,
            Demand: (earlyEye ? 200 : 1) * (step < 60 ? 1 : 0.8) })
          if (step === 85 || step === 118) {
            world.usePart('infeed')
            world.usePart('infeed')
          }
          engine.step()
          samples.push(world.behaviorTagWrites())
        }
        const { count, colors } = world.frame()
        return { samples, colors: colors.slice(0, 3 * count), count }
      } finally {
        engine.dispose()
      }
    }
    const a = sample(reference), b = sample(guidedProject(copy))
    expect(a.samples[5]).toMatchObject({ Eye: true, Moving: true, Released: 0 })
    expect(a.samples[6]).toMatchObject({ Eye: earlyEye, Released: 1 })
    expect(a.samples[7]!.Eye).toBe(false)
    expect(a.samples.some(row => row.Pulse === true)).toBe(true)
    expect(a.samples.at(-1)!.Travel).toBeGreaterThan(2)
    expect(a.count).toBeGreaterThan(1)
    expect(a.colors.slice(0, 3)).toEqual(Float32Array.of(0.2, 0.4, 0.8))
    for (let i = 0; i < a.samples.length; i++) expect(b.samples[i], 'step ' + i).toEqual(a.samples[i])
    expect(b.colors).toEqual(a.colors)
    expect(b.count).toBe(a.count)
  })
}

it('keeps identical counts, cycle times and surviving ids on a continuous line with a blocked outlet', () => {
  const copy = structuredClone(project)
  const sink = catalog.find(p => p.id === 'oip.despawner')!
  copy.packages!.push(sink)
  for (const pkg of copy.packages!) registerPackage(pkg, true)
  const { parts, version } = copy.scene
  parts.push({ id: 'exit', type: 'part', packageId: sink.id, position: [3.3, 0.8, 0], rotationY: Math.PI / 2,
    params: { length: 1.2, height: 1, width: 0.58, countTag: 'Done', cycleTag: 'Mean', rateTag: 'Rate', blockTag: 'Hold' } })
  const sample = (make: ProjectTestFactory) => {
    const engine = make({ parts, version }, { hz })
    const { world } = engine
    const samples = []
    try {
      for (let step = 0; step < 60 * hz; step++) {
        world.setBehaviorInputTags({ Hold: step >= 150 && step < 184 })
        engine.step()
        const tags = world.behaviorTagWrites()
        if (step % hz === 0 || tags.Done !== samples.at(-1)?.tags.Done) {
          const f = world.frame()
          samples.push({ step, tags, ids: [...f.ids.slice(0, f.count)], measurements: world.measurements() })
        }
      }
      return { samples, measurements: world.measurements(), hash: world.stateHash() }
    } finally {
      engine.dispose()
    }
  }
  const a = sample(reference), b = sample(guidedProject(copy))
  expect(a.measurements).toMatchObject({ spawnedTotal: 30, completedTotal: 29, liveCount: 1 })
  expect(a.samples.find(s => s.tags.Done === 1)?.step).toBe(184)
  expect(b.samples).toEqual(a.samples)
  expect(b.measurements).toEqual(a.measurements)
  expect(b).toEqual(sample(guidedProject(copy)))
})

function transferLine(speed: number, id = 'takeaway') {
  const copy = structuredClone(project)
  const sink = catalog.find(p => p.id === 'oip.despawner')!
  copy.packages!.push(sink)
  for (const pkg of copy.packages!) registerPackage(pkg, true)
  const parts = copy.scene.parts
  const exit = structuredClone(parts.find(p => p.id === 'belt')!)
  if (exit.type !== 'part') throw Error('Missing belt')
  exit.id = id
  exit.position[0] = 4.17
  Object.assign(exit.params, { speed, runTag: 'Second' })
  parts.unshift(exit)
  parts.find(p => p.id === 'eye')!.position[0] = 5.67
  parts.push({ id: 'out', type: 'part', packageId: sink.id, position: [7.47, 0.8, 0], rotationY: 0,
    params: { width: 1.2, height: 1, length: 0.56, countTag: 'Done' } })
  return copy
}

function transferRun(make: ProjectTestFactory, line: typeof project) {
  const engine = make(line.scene, { hz })
  const { world } = engine
  const edges: number[] = [], exits: number[] = []
  const front: { id: number; x: number }[] = []
  let blocked = false
  try {
    for (let i = 0; i < 24 * hz; i++) {
      engine.step()
      const { Eye, Done } = world.behaviorTagWrites()
      const frame = world.frame()
      front.push({ id: frame.ids[0]!, x: frame.positions[0]! })
      if (Eye !== blocked) {
        edges.push(i)
        blocked = !!Eye
      }
      if (Done !== exits.length) exits.push(i)
    }
    return { edges, exits, front, values: world.measurements(), hash: world.stateHash() }
  } finally {
    engine.dispose()
  }
}

// On the slowest belt one centimetre of travel takes up to three steps.
for (const [speed, count, tolerance] of [[0.25, 4, 3], [0.5, 8, 1], [1.5, 10, 1]] as const) {
  it('transfers onto a second belt at ' + speed + ' m/s', () => {
    const line = transferLine(speed)
    const a = transferRun(reference, line)
    const b = transferRun(guidedProject(line), line)
    expect(a.exits).toHaveLength(count)
    let peak = 0
    b.front.forEach(({ id, x }, i) => {
      const other = a.front[i]!
      if (id === other.id) peak = Math.max(peak, Math.abs(x - other.x))
    })
    expect(peak).toBeLessThan(0.01)
    expect(b.values.spawnedTotal).toBe(a.values.spawnedTotal)
    expect(b.values.completedTotal).toBe(a.values.completedTotal)
    expect(b.edges).toHaveLength(a.edges.length)
    expect(b.exits).toHaveLength(a.exits.length)
    for (const key of ['edges', 'exits'] as const)
      b[key].forEach((t, i) => expect(Math.abs(t - a[key][i]!)).toBeLessThanOrEqual(tolerance))
    expect(transferRun(guidedProject(line), line)).toEqual(b)
  })
}

function queueLine(id: string, shift = 0) {
  const line = transferLine(1, id)
  line.scene.parts.find(p => p.id === 'infeed')!.position[0] += shift
  line.stProgram = line.stProgram!.replace('JamAlarm : BOOL;', 'JamAlarm : BOOL; Second : BOOL;')
    .replace('Blocked : TON;', 'Blocked : TON; DelayedStart : TON;') +
    '\nDelayedStart(IN := TRUE, PT := T#11s); Second := DelayedStart.Q;\n'
  return line
}

function queueRun(make: ProjectTestFactory, line: typeof project) {
  const trace = new TraceRecorder(['BeltRun', 'Second', 'Eye', 'Done', 'JamAlarm'])
  let front = 0
  const test: TestSpec = {
    inputs: project.tests!.find(t => !t.faults?.length)!.inputs,
    duration: 24,
    checks: [
      { at: 10.5, tag: 'Second', equals: false }, { at: 11.5, tag: 'Second', equals: true },
      { at: 14, tag: 'JamAlarm', equals: true }, { at: 14, tag: 'BeltRun', equals: false },
      { at: 20, tag: 'Done', equals: 5 },
    ],
  }
  const result = runProjectTestWithEngine(make, line, test, {
    trace, onFrame(frame) {
      if (frame.simTime === 10.5) front = frame.positions[0]!
    },
  })
  expect(result.ok).toBe(true)
  const changes = (tag: string) => trace.result().find(t => t.tag === tag)!.changes.map(c => c.t)
  const alarm = changes('JamAlarm')[0]!
  const eye = changes('Eye')
  expect(front).toBeGreaterThan(5)
  expect(Math.abs(alarm - eye[0]! - 2)).toBeLessThan(1 / hz)
  return { alarm, eye, front, exits: changes('Done') }
}

it('pushes the queue over a stopped joint and trips the running PLC after the downstream restart', () => {
  // Changing the shared guard owner can change Contacts's contact order.
  // Compare the physical count and the alarm separately from beam gaps.
  const guidedRuns = ['b', 'takeaway'].map(id => {
    const line = queueLine(id)
    const a = queueRun(reference, line), b = queueRun(guidedProject(line), line)
    console.log('transfer', id, JSON.stringify({ contacts: a, guided: b }))
    // A pushed row can lean sideways in Contacts, and its front then lands up to
    // 0.2 m away. The guided lane is straight, so compare the usual front.
    const fronts = [0.001, 0.002, 0.003, 0.005].map(shift => queueRun(reference, queueLine(id, shift)).front)
    const usual = [a.front, ...fronts].sort((x, y) => x - y)[2]!
    expect(Math.abs(usual - b.front)).toBeLessThan(0.03)
    expect(b.exits).toHaveLength(a.exits.length)
    b.exits.forEach((t, i) => expect(Math.abs(t - a.exits[i]!)).toBeLessThan(0.15))
    return b
  })
  expect(guidedRuns[1]).toEqual(guidedRuns[0])
})

function observe(factory: ProjectTestFactory, test: TestSpec, source = project) {
  const trace = new TraceRecorder(['Eye', 'JamAlarm', 'BeltRun', 'Infeed'])
  const frames: Float32Array[] = []
  const contacts = new Map<number, ReadonlyMap<number, readonly string[]>>()
  const result = runProjectTestWithEngine(factory, source, test, {
    trace, onFrame(frame, extras) {
      frames.push(frame.positions.slice(0, frame.count * 3))
      if (Number.isInteger(frame.simTime)) contacts.set(frame.simTime, extras.contacts!())
    },
  })
  return { contacts, frames, result, signals: trace.result() }
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const p = (q: number) => +sorted[Math.ceil(q * samples.length) - 1]!.toFixed(5)
  return { n: samples.length, p05: p(0.05), median: p(0.5), p95: p(0.95), max: p(1) }
}

function compareMotion(a: Float32Array[], b: Float32Array[]) {
  const belt = spec.belts[0]!, feed = spec.spawners[0]!, eye = spec.eyes[0]!
  const end = belt.x + belt.hx
  const track: number[] = [], tail: number[] = []
  const throughput = (line: number) => [a, b].map(frames => {
    const ids = new Set<number>()
    for (const frame of frames)
      for (let i = 0; i < frame.length; i += 3) if (frame[i]! > line) ids.add(i)
    return ids.size
  })
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!, right = b[i]!
    for (let j = 0; j < left.length; j += 3) {
      const d = Math.hypot(left[j]! - right[j]!, left[j + 1]! - right[j + 1]!, left[j + 2]! - right[j + 2]!)
      // A carton that reaches the pile past the end moves with the pile.
      const piled = [left, right].some(p => p.some((x, k) => k % 3 === 0 && k !== j
        && x + feed.hx > end && Math.abs(x - p[j]!) < feed.hx + Math.hypot(feed.hx, feed.hz)))
      const group = Math.max(left[j]!, right[j]!) + feed.hx <= end && !piled ? track : tail
      group.push(d)
    }
  }
  return { track: stats(track), discharge: stats(tail), pastEye: throughput(eye.x + feed.hx), pastEnd: throughput(end) }
}

for (const test of project.tests!) {
  const jam = !!test.faults?.some(f => f.kind === 'jam')
  const scenario = jam ? 'jam' : 'flow'
  it('compares guided ' + scenario + ' against Contacts and repeats it', () => {
    const a = observe(reference, test)
    const b = observe(guided, test)
    expect(a.result.ok && b.result.ok).toBe(true)
    expect(b.result.checks.length).toBe(jam ? 9 : 4)
    expect(b.signals).toEqual(a.signals)
    expect(b.frames.map(f => f.length)).toEqual(a.frames.map(f => f.length))
    expect(b.frames.length).toBe(test.duration * hz)
    expect(b.frames.at(-1)!.length / 3).toBe(jam ? 5 : 6)
    expect(observe(guided, test)).toEqual(b)
    const comparison = compareMotion(a.frames, b.frames)
    console.log(scenario, JSON.stringify(comparison))
    expect(comparison.pastEye[0]).toBe(comparison.pastEye[1])
    expect(comparison.pastEnd[0]).toBe(comparison.pastEnd[1])
    expect(comparison.track.max).toBeLessThan(0.005)
    // Moving the feed by 0.1 mm shifts where a carton rests on the pile by 0.1 m
    // in either solver, so they need only agree to half a carton.
    expect(comparison.discharge.max).toBeLessThan(spec.spawners[0]!.hx)
    if (jam) {
      for (let t = 3; t <= 12; t++) expect(b.contacts.get(t)).toEqual(a.contacts.get(t))
      expect(b.contacts.get(10)?.get(2)).toEqual(['belt', 'cargo 1', 'cargo 3'])
      const alarm = b.signals.find(s => s.tag === 'JamAlarm')!
      expect(alarm.changes.map(c => c.v)).toEqual([true, false, true, false])
      expect(b.frames[12 * hz - 1]![0]).toBe(b.frames[3 * hz - 1]![0])
      expect(b.frames[14 * hz - 1]![0]).toBeGreaterThan(b.frames[12 * hz - 1]![0]!)
      expect(b.result.facts.some(f => f.kind === 'stalled')).toBe(true)
    } else {
      expect(b.contacts.get(5)?.get(1)).toEqual(['floor'])
      expect(b.contacts.get(12)?.get(3)).toContain('cargo 4')
    }
  })
}

it('keeps the failure visible when a slow alarm lets the jam back up to the feed', () => {
  const a = observe(reference, jamTest, delayed)
  const b = observe(guided, jamTest, delayed)
  expect(b.result.ok).toBe(false)
  expect(b.result.checks.find(c => !c.ok)?.failedAt).toBe(7)
  expect(b.result.checks.map(c => c.ok)).toEqual(a.result.checks.map(c => c.ok))
  expect(b.frames.map(f => f.length)).toEqual(a.frames.map(f => f.length))
  expect(b.frames.every(f => f.every(Number.isFinite))).toBe(true)
  expect(b).toEqual(observe(guided, jamTest, delayed))
  expect(b.signals).toEqual(a.signals)
  // The extra release sits on the queue. Resolving the overlap must
  // not launch it above two stacked cartons.
  const h = spec.spawners[0]!.hy
  const belt = spec.belts[0]!
  for (const f of b.frames) {
    for (let j = 1; j < f.length; j += 3) expect(f[j]).toBeLessThanOrEqual(belt.y + belt.hy + 3 * h + 0.005)
  }
})

it.runIf(process.env.OIP_KERNEL_NATIVE === '1')('compares every guided step on native Rust and Wasm', () => {
  const inputs: Buffer[] = [], outputs: Buffer[] = []
  let partial = 0
  function capture(spec: ReturnType<typeof projectSpec>) {
    const layout = guidedLayout(spec)
    return beltEngine(spec, rate => {
      const wasm = guidedKernel()
      return new GuidedSolver(layout, rate, {
        ...wasm, guided_step(...args) {
          const [words, lanes, segments, eyes, count, dt, joins, outlets, mode] = args
          if (mode === 2) partial++
          const base = wasm.guided_base(lanes)
          const snapshot = (extra: number) => {
            const header = Buffer.alloc(40)
            header.write('OIG1')
            ;[words, lanes, segments, eyes, count, joins, outlets].forEach((n, i) => header.writeUInt32LE(n, 4 + i * 4))
            header.writeDoubleLE(dt, 32)
            return Buffer.concat([header, new Uint8Array(wasm.memory.buffer, base, words * 8 + extra)])
          }
          inputs.push(snapshot(0))
          const result = wasm.guided_step(...args)
          outputs.push(snapshot(28 * count))
          // Record every step, including repeated settled frames.
          return result === GUIDED_SETTLED ? 0 : result
        },
      })
    })
  }
  const factory = capture(spec)
  for (const test of project.tests!) expect(runProjectTestWithEngine(factory, project, test).ok).toBe(true)
  expect(inputs).toHaveLength(1650)
  expect(runProjectTestWithEngine(factory, delayed, jamTest).ok).toBe(false)
  expect(inputs).toHaveLength(2580)
  const line = queueLine('takeaway')
  queueRun(capture(projectSpec(line)), line)
  const slow = transferLine(0.25)
  transferRun(capture(projectSpec(slow)), slow)
  expect(inputs).toHaveLength(2580 + 2 * 24 * hz)
  // Native replay rebuilds every pose from the input image alone. Run
  // the browser kernel with a mix of moving and parked lanes.
  const hall = structuredClone(spec)
  for (let i = 1; i < 6; i++) {
    const z = i * 2.5
    const belt = hall.belts[0]!, eye = hall.eyes[0]!
    hall.belts.push({ ...belt, id: 'belt' + i, z, drive: { ...belt.drive, run: 'Other' } })
    hall.spawners.push({ ...hall.spawners[0]!, id: 'feed' + i, z, runTag: 'Other' })
    hall.eyes.push({ ...eye, id: 'eye' + i, z: eye.z + z, tag: 'Eye' + i, precedingFeeds: i + 1 })
  }
  partial = 0
  const mixed = capture(hall)(project.scene, { hz, flowFacts: false })
  mixed.world.setBehaviorDrivenTags(['BeltRun', 'Infeed', 'Other'])
  for (let i = 0; i < 7 * hz; i++) {
    mixed.world.setBehaviorInputTags({ BeltRun: true, Infeed: true, Other: i < hz || i >= 6 * hz })
    mixed.step()
  }
  mixed.dispose()
  expect(partial).toBeGreaterThan(3 * hz)
  expect(inputs).toHaveLength(2580 + 55 * hz)
  const station = structuredClone(project)
  station.packages!.push(catalog.find(p => p.id === 'oip.blade-stop')!)
  station.scene.parts.push({ type: 'part', id: 'blade', packageId: 'oip.blade-stop',
    position: [2, 0.8, 0], rotationY: 0, params: { tag: 'Raise' } })
  const cell = projectSpec(station)
  cell.belts[0]!.drive.setpoint = 'Demand'
  const reversible = capture(cell)(station.scene, { hz })
  reversible.world.setBehaviorDrivenTags(['Demand', 'Infeed', 'Raise'])
  for (let i = 0; i < 6 * hz; i++) {
    reversible.world.setBehaviorInputTags({ Demand: i < 3 * hz || i >= 4 * hz ? 1 : -1,
      Infeed: i < hz, Raise: i < 3 * hz })
    reversible.step()
  }
  reversible.dispose()
  const incline = structuredClone(project)
  Object.assign(incline.scene.parts.find(p => p.id === 'belt')!.params,
    { segments: [[1.5, 0], [2, 12], [1.5, -12]] })
  const ramp = capture(projectSpec(incline))(incline.scene, { hz })
  for (let i = 0; i < 6 * hz; i++) ramp.step()
  ramp.dispose()
  expect(inputs).toHaveLength(2580 + 67 * hz)
  const input = Buffer.concat(inputs)
  if (process.env.OIP_GUIDED_TRACE_PATH) writeFileSync(process.env.OIP_GUIDED_TRACE_PATH, input, { flag: 'wx' })
  compareNative(input, outputs)
  console.log('Matched', inputs.length, 'OIG1 records,', input.length, 'input bytes')
})

it.runIf(process.env.OIP_ENGINE_TIMING === '1')('times alternating warm project runs including checks and flow facts', () => {
  const engines = ['contacts', 'guided'] as const
  const rounds = 24, warmup = 6
  for (const test of project.tests!) {
    const samples = { contacts: [] as number[][], guided: [] as number[][] }
    for (let r = 0; r < warmup + rounds; r++) for (let k = 0; k < 2; k++) {
      const name = engines[(r + k) % 2]!
      const timing = { setupMs: 0, simMs: 0, checkMs: 0 }
      const begin = performance.now()
      const factory = name === 'guided' ? guidedProject(project) : reference
      const result = runProjectTestWithEngine(factory, project, test, { timing })
      const elapsed = performance.now() - begin
      if (!result.ok) throw Error('Failed during benchmark')
      if (r >= warmup) samples[name].push([elapsed, timing.simMs / (hz * test.duration)])
    }
    for (const name of engines) {
      const rows = samples[name]
      console.log('BENCH', test.faults?.length ? 'jam' : 'flow', name, JSON.stringify({
        runMs: stats(rows.map(row => row[0]!)), stepMs: stats(rows.map(row => row[1]!)),
      }))
    }
  }
})
