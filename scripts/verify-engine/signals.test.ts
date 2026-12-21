import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import initContacts from '../../src/sim/contactModule'
import { expect, it } from 'vitest'
import { registerPackage, setBuiltInPackages } from '../../src/core/parts/partRegistry'
import { allPartDiagnostics, clearPartDiagnostics } from '../../src/core/parts/partDiagnostics'
import { createSdkPart } from '../../src/core/scene/scene'
import { SCENE_VERSION } from '../../src/core/types'
import { PROJECT_VERSION, type ProjectJSON } from '../../src/core/project/project'
import { demoProject } from '../../src/editor/demo/demoAcceptance'
import { createPlcDemoScene } from '../../src/editor/demo/demoScenes'
import { bundledPackagesFromData } from '../../src/editor/parts/bundledPackageData'
import { SimulationEngine } from '../../src/sim/engine'
import { resumeCheckpoint } from '../../src/sim/reproduce'
import { EngineRecording } from '../../src/sim/engineRecording'
import { FrameWireEncoder } from '../../src/sim/frameWire'
import { PoseCursor } from '../../src/core/cargoChanges'
import { projectEngine } from '../bench-sim/projectEngine'
import { componentLine } from './componentLine'
import { profileDemo } from './profileDemo'
import { distribution, factory, kinds } from '../bench-factory/line.mjs'

const contacts = await initContacts()
const builtins = bundledPackagesFromData()
for (const pkg of builtins) registerPackage(pkg, true)
setBuiltInPackages(builtins)
const packages = builtins.filter(p => kinds.includes(p.id))
type Mode = 'reference' | 'indexed'

function line(parts: number, cargo: number, encoders: boolean): ProjectJSON {
  const spec = factory({ parts, cargo, mode: 'production' })
  if (encoders) {
    const pulses: string[] = []
    for (const part of spec.parts) if (part.packageId === kinds[0]) {
      const pulseTag = 'Pulse' + pulses.length
      part.params.pulseTag = pulseTag
      pulses.push(pulseTag)
    }
    spec.program = spec.program.replace('VAR_INPUT', 'VAR_INPUT\n' + pulses.join(', ') + ' : BOOL;')
  }
  return { version: PROJECT_VERSION, name: 'Factory', packages,
    scene: { version: SCENE_VERSION, parts: spec.parts }, stProgram: spec.program, stScanMs: 10, simHz: 60 }
}

/** The PLC reverses every 0.75 s. A complete reversal takes 0.6 s. */
function drives(distinct = false): ProjectJSON {
  const spec = factory({ parts: 1000, cargo: 0, mode: 'production' })
  const parts = spec.parts.filter(p => p.packageId === kinds[0])
  for (const [i, part] of parts.entries()) {
    Object.assign(part.params, { fpmUnits: false, runTag: '', speedTag: 'Request', speedAt30: 1,
      accelTime: distinct ? 0.35 + i * 0.0002 : 0.4, decelTime: 0.2, velocityTag: i === 0 ? 'Feedback' : '' })
  }
  const stProgram = `VAR_INPUT Feedback : REAL; END_VAR
VAR_OUTPUT Request : REAL; END_VAR
VAR Cycle : DINT; END_VAR
IF (Cycle MOD 150) < 75 THEN Request := 1.0; ELSE Request := -1.0; END_IF;
Cycle := Cycle + 1;`
  return { version: PROJECT_VERSION, name: 'Drives', packages, stProgram, stScanMs: 10, simHz: 60,
    scene: { version: SCENE_VERSION, parts } }
}

/** Adjacent blades share a command, alternating groups reverse out of phase. */
function blades(): ProjectJSON {
  const parts: ProjectJSON['scene']['parts'] = []
  for (let i = 0; i < 300; i++) {
    parts.push({ type: 'part', id: 'blade' + i, packageId: 'oip.blade-stop',
      position: [(i % 20) * 3, 1, Math.floor(i / 20) * 3], rotationY: 0,
      params: { tag: i < 150 ? 'Raise' : 'Other' } })
  }
  const stProgram = 'VAR_OUTPUT Raise, Other : BOOL; END_VAR VAR Cycle : DINT; END_VAR\n' +
    'Cycle := Cycle + 1; Raise := (Cycle MOD 32) < 16; Other := (Cycle MOD 24) < 12;'
  return { version: PROJECT_VERSION, name: 'Blades', simHz: 60, stScanMs: 10, stProgram,
    packages: builtins.filter(p => p.id === 'oip.blade-stop'),
    scene: { version: SCENE_VERSION, parts } }
}

/** One quarter of the rigs move. The rest keep issuing a held pose. */
function actuators(): ProjectJSON {
  const parts: ProjectJSON['scene']['parts'] = []
  for (let i = 0; i < 100; i++) {
    const x = (i % 10) * 10
    const z = Math.floor(i / 10) * 10
    const moving = i % 4 === 0
    parts.push({ type: 'part', id: 'gantry' + i, packageId: 'oip.gantry', position: [x, 1, z], rotationY: 0,
      params: { mode: 'position', executeTag: moving ? 'StartMove' : '', targetXTag: 'TargetX', actualXTag: 'ActualX' + i } })
    parts.push({ type: 'part', id: 'blade' + i, packageId: 'oip.blade-stop', position: [x + 4, 1, z], rotationY: 0,
      params: { tag: moving ? 'Raise' : '' } })
  }
  const stProgram = `VAR_INPUT ActualX0 : REAL; END_VAR
VAR_OUTPUT StartMove, Raise : BOOL; TargetX : REAL; END_VAR
VAR Cycle : DINT; END_VAR
Cycle := Cycle + 1;
IF (Cycle MOD 400) < 200 THEN TargetX := 0.5; ELSE TargetX := 0.0; END_IF;
StartMove := (Cycle MOD 200) = 5;
Raise := ActualX0 > 0.1;`
  return { version: PROJECT_VERSION, name: 'Actuators', simHz: 60, stScanMs: 10, stProgram,
    packages: builtins.filter(p => p.id === 'oip.gantry' || p.id === 'oip.blade-stop'),
    scene: { version: SCENE_VERSION, parts } }
}

function checkRun(engine: ReturnType<typeof projectEngine>, mode: Mode) {
  const world = engine.world
  if (world.physicsErrors.steps || allPartDiagnostics().length || !engine.controller!.snapshot({ watch: false }).scansRun)
    throw new Error('Incomplete simulation ' + JSON.stringify(allPartDiagnostics().slice(0, 2)))
  expect(!!world.behaviorSignals()).toBe(mode === 'indexed')
}

function trace(project: ProjectJSON, mode: Mode, ticks: number) {
  clearPartDiagnostics()
  const engine = projectEngine(contacts, project, { signalMode: mode })
  try {
    const recording = new EngineRecording(engine)
    const steps = []
    const w = engine.world
    let pulses = 0
    let raised = false
    const feedback = new Set<number>()
    for (let i = 1; i <= ticks; i++) {
      engine.step()
      const plc = engine.controller!
      const { inputs, outputs, scansRun } = plc.snapshot({ watch: false })
      if (inputs.Pulse0 === true) pulses++
      if (typeof inputs.Feedback === 'number') feedback.add(inputs.Feedback)
      const frame = w.frame()
      if (outputs.Raise === true && Number(frame.joints?.blade0?.raise) > 0) raised = true
      const signals = createHash('sha256').update(JSON.stringify([inputs, outputs, scansRun, w.behaviorTagWrites(),
        frame.joints, frame.lamps, frame.values, frame.conveyorSpeeds, frame.tags, frame.beamHits, frame.marks, w.drainFlowFacts()])).digest('hex')
      steps.push({ physicsAndParts: w.stateHash(), controller: plc.stateHash(), signals })
      if (i % (w.hz / 20) === 0) recording.sample()
    }
    checkRun(engine, mode)
    const bytes = createHash('sha256')
    for (const chunk of recording.file('verify')) bytes.update(chunk)
    return { steps, pulses, raised, feedback, recording: bytes.digest('hex'), events: w.flowFactsOf().facts.length }
  } finally { engine.dispose() }
}

function timedRun(project: ProjectJSON, mode: Mode, ms: number[], module: typeof contacts, trace?: string[], benchReferenceSensors = false) {
  const engine = projectEngine(module, project, { signalMode: mode, benchReferenceSensors })
  const w = engine.world
  const execution = (w as unknown as { parts: { callCount: number } }).parts
  let calls = 0
  const encoder = new FrameWireEncoder()
  const cursor = new PoseCursor()
  return {
    world: w,
    step(i: number) {
      const start = performance.now()
      engine.step()
      const { frame, records } = w.publicationFrame(true, encoder)
      cursor.read(frame)
      encoder.encode(frame.partIds, frame.dressings, frame.shapes, frame.shapeRefs, frame.loads)
      const facts = w.drainFlowFacts()
      if (trace) trace.push(createHash('sha256').update(JSON.stringify([execution.callCount, records, facts])).digest('hex'))
      if (i >= 0) {
        ms.push(performance.now() - start)
        calls += execution.callCount
      }
    },
    calls: () => calls,
    drives: () => w.phaseMs.drives,
    result() {
      checkRun(engine, mode)
      return { world: w.stateHash(), plc: engine.controller!.stateHash() }
    },
    dispose() { engine.dispose() },
  }
}

// The compact layout keeps different private state. Compare every public
// output by part and signal name as well as the full controller at each tick.
it('parity of compiled devices with SDK behavior on lines without products', () => {
  for (const project of [line(2000, 0, true), drives(), drives(true), blades()]) {
    const ref = projectEngine(contacts, project, { signalMode: 'reference' })
    const compiled = projectEngine(contacts, project)
    try {
      expect(compiled.physics).toBe('industrial')
      for (let i = 0; i < 120; i++) {
        ref.step()
        compiled.step()
        expect(compiled.controller!.stateHash()).toBe(ref.controller!.stateHash())
        expect(compiled.world.behaviorTagWrites()).toEqual(ref.world.behaviorTagWrites())
        const a = compiled.world.frame(), b = ref.world.frame()
        for (const key of ['joints', 'lamps', 'values', 'conveyorSpeeds', 'tags', 'beamHits', 'marks', 'displays'] as const)
          expect(a[key] ?? {}, key + ' at step ' + i).toEqual(b[key] ?? {})
        expect(compiled.world.drainFlowFacts()).toEqual(ref.world.drainFlowFacts())
      }
    } finally { ref.dispose(); compiled.dispose() }
  }
})

const cases: Array<{
  label: string; project: () => ProjectJSON; ticks?: number; samples?: number; encoders?: boolean; motion?: boolean
}> = [
  { label: 'demo', project: () => demoProject(createPlcDemoScene(), 120), ticks: 1440, samples: 1200 },
  ...([[500, 100], [2000, 500], [10000, 1000]] as const).map(([parts, cargo]) => ({
    label: parts + ' parts / ' + cargo + ' boxes', project: () => line(parts, cargo, false),
  })),
  { label: '1000 encoders', project: () => line(2000, 0, true), encoders: true },
  { label: '500 ramps', project: drives, samples: 360 },
  { label: '500 distinct ramps', project: () => drives(true), samples: 360 },
  { label: 'ECS mixed stations', project: componentLine, samples: 600 },
  { label: '300 blades', project: blades, motion: true, samples: 600 },
  { label: '200 actuators', project: actuators, motion: true, samples: 600 },
]
for (const scenario of cases) {
  const { label, project } = scenario
  it('parity ' + label, () => {
    const scene = project()
    const ticks = scenario.ticks ?? 120
    const ref = trace(scene, 'reference', ticks)
    const indexed = trace(scene, 'indexed', ticks)
    for (let i = 0; i < ticks; i++) expect(indexed.steps[i], label + ' step ' + (i + 1)).toEqual(ref.steps[i])
    if (scenario.encoders) {
      expect(indexed.pulses).toBeGreaterThan(0)
      expect(indexed.pulses).toBeLessThan(ticks)
    }
    if (project === drives) {
      expect(indexed.feedback.has(30)).toBe(true)
      expect(indexed.feedback.has(-30)).toBe(true)
      expect(indexed.feedback.size).toBeGreaterThan(24)
    }
    if (scenario.motion) expect(indexed.raised).toBe(true)
    expect(indexed.recording).toEqual(ref.recording)
    console.log(label, ticks, 'steps matched, events', ref.events, 'recording', ref.recording.slice(0, 16))
  })
  it('timing ' + label, async () => {
    const scene = project()
    const samples = { indexed: [] as number[], reference: [] as number[] }
    const second = await initContacts()
    const ticks = scenario.samples ?? 120
    for (const reverse of [false, true]) {
      clearPartDiagnostics()
      globalThis.gc?.()
      const a = timedRun(scene, 'reference', samples.reference, reverse ? second : contacts)
      try {
        const b = timedRun(scene, 'indexed', samples.indexed, reverse ? contacts : second)
        try {
          for (let i = -scene.simHz!; i < ticks; i++) {
            if (Boolean(i % 2) === reverse) { a.step(i); b.step(i) }
            else { b.step(i); a.step(i) }
          }
          expect(b.result()).toEqual(a.result())
        } finally { b.dispose() }
      } finally { a.dispose() }
    }
    console.log(label, 'ms/step', { reference: distribution(samples.reference), indexed: distribution(samples.indexed) })
  })
}

// These archived scripts tick the blink and conveyor clocks every step.
// They use the catalog rig's single stack pose and per-hinge photoeyes.
const timedControllers = [
  'oip.pallet-dispenser/48850-1vnbldulxev', 'oip.flex-conveyor/56466-131xer417ei',
]

it('controller scheduling', () => compareControllers([
  'oip.six-axis-robot/44428-1mjow3vf2vx', 'oip.agv/23437-19pn7fq9kyh', ...timedControllers,
]))

it('timer scheduling', () => compareControllers(timedControllers))

async function compareControllers(paths: string[]) {
  const scene = demoProject(createPlcDemoScene(), 120)
  const versions = paths.map(path => JSON.parse(readFileSync('test-corpus/parts/' + path + '.json', 'utf8')))
  const current = versions.map(v => builtins.find(pkg => pkg.id === v.id)!)
  const old = current.map((pkg, i) => ({ ...pkg, behavior: versions[i].behavior }))
  return compareDispatch({ ...scene, packages: old }, { ...scene, packages: current })
}

it('beam dependencies', async () => {
  const demo = demoProject(createPlcDemoScene(), 120)
  await compareDispatch(demo, demo, world => {
    Object.defineProperty(world['bus'].plan.devices, 'beamsChanged', { value: () => true })
  })
})

async function compareDispatch(baseline: ProjectJSON, scene: ProjectJSON, configure?: (world: ReturnType<typeof projectEngine>['world']) => void) {
  const second = await initContacts()
  const every: number[] = [], reactive: number[] = []
  let before = 0, after = 0
  for (const swap of [false, true]) {
    clearPartDiagnostics()
    globalThis.gc?.()
    const a = timedRun(baseline, 'indexed', every, swap ? second : contacts)
    try {
      configure?.(a.world)
      const b = timedRun(scene, 'indexed', reactive, swap ? contacts : second)
      try {
        for (let i = 0; i < 90 * scene.simHz!; i++) {
          const sample = i - scene.simHz!
          if (Boolean(i % 2) === swap) { a.step(sample); b.step(sample) }
          else { b.step(sample); a.step(sample) }
          if ((i + 1) % scene.simHz! === 0) expect(b.result(), 'step ' + (i + 1)).toEqual(a.result())
        }
        before += a.calls()
        after += b.calls()
      } finally { b.dispose() }
    } finally { a.dispose() }
  }
  expect(after).toBeLessThan(before)
  console.log('Demo ms/step', { baseline: distribution(every), current: distribution(reactive), calls: { before, after } })
}

it('runtime profile', async () => {
  const { runtimeProfile } = await import('./runtimeProfile')
  const project = demoProject(createPlcDemoScene(), 120)
  await runtimeProfile(() => projectEngine(contacts, project), engine => checkRun(engine, 'indexed'))
})

function parcelLine(module: typeof contacts, lanes: number, soft: number) {
  const belt = builtins.find(p => p.id === 'oip.belt-conveyor')!
  const box = builtins.find(p => p.id === 'oip.box')!
  const parts = []
  for (let i = 0; i < lanes; i++) {
    const deck = createSdkPart(belt, 'bed' + i, [-3, 1, 2 * i], 0)
    Object.assign(deck.params, { length: 6, segments: [[6, 0]], width: .8, speedTag: 'Speed', accelTime: 0, decelTime: 0 })
    const item = createSdkPart(box, 'box' + i, [-2, 1.16, 2 * i], 0)
    Object.assign(item.params, { height: .3, mass: 2, cargoModel: i < soft ? 'softParcel' : 'rigid' })
    parts.push(deck, item)
  }
  const engine = new SimulationEngine(module, { version: SCENE_VERSION, parts, packages: [belt, box] }, { hz: 120 })
  engine.world.setBehaviorDrivenTags(['Speed'])
  engine.world.setBehaviorInputTags({ Speed: 1 })
  return engine
}

function checkParcels(engine: SimulationEngine, lanes: number, soft: number) {
  const frame = engine.world.frame()
  expect(engine.world.physicsErrors.flags).toBe(0)
  expect(frame.count).toBe(lanes)
  expect(frame.deformations?.length ?? 0).toBe(soft)
  for (const mesh of frame.deformations ?? []) expect(mesh.positions.every(Number.isFinite)).toBe(true)
  for (let i = 0; i < frame.count; i++) {
    expect(frame.positions[i * 3]).toBeGreaterThan(1.6)
    expect(frame.positions[i * 3]).toBeLessThan(2.1)
    expect(frame.positions[i * 3 + 1]).toBeCloseTo(1.15, 1)
    expect(frame.positions[i * 3 + 2]).toBeCloseTo(i * 2, 1)
  }
  return frame.positions
}

it('parcel transport cost', () => {
  function sample(soft: number): number {
    const engine = parcelLine(contacts, 8, soft)
    try {
      for (let s = 0; s < 120; s++) engine.step()
      const start = performance.now()
      for (let s = 0; s < 360; s++) engine.step()
      const ms = (performance.now() - start) / 360
      checkParcels(engine, 8, soft)
      return ms
    } finally { engine.dispose() }
  }
  const counts = [0, 1, 4, 8]
  const samples = counts.map(() => [] as number[])
  for (let pass = 0; pass <= 5; pass++) {
    for (let n = 0; n < counts.length; n++) {
      const i = pass % 2 ? n : counts.length - 1 - n
      const ms = sample(counts[i]!)
      if (pass) samples[i]!.push(ms)
    }
  }
  counts.forEach((n, i) => {
    const runs = samples[i]!.sort((a, b) => a - b)
    console.log(n, 'soft of 8, ms/step', { median: runs[Math.floor(runs.length / 2)], runs })
  })
})

it('parcel transport cost on 200 lanes', async () => {
  const second = await initContacts()
  const warmup = 120, ticks = 360
  const cost = () => ({ step: [] as number[], solver: [] as number[] })
  const coupled = cost(), local = cost()
  let maxFinalDriftM = 0
  function run(module: typeof contacts, samples: ReturnType<typeof cost>) {
    const engine = parcelLine(module, 200, 1)
    const { world } = engine
    // The control resolves the whole line at the parcel integration rate.
    const solver = world['system']
    const step = solver.step.bind(solver)
    const count = samples === coupled ? 3 : 1
    let passes = 0
    Object.defineProperty(solver, 'step', { value(dt: number) {
      let errors = 0
      for (let i = 0; i < count; i++) {
        errors |= step(dt / count)
        passes += solver.collisionPasses
      }
      return errors
    } })
    return {
      step(i: number) {
        const before = world.phaseMs.solver
        const start = performance.now()
        engine.step()
        if (i >= 0) {
          samples.step.push(performance.now() - start)
          samples.solver.push(world.phaseMs.solver - before)
        }
      },
      finish() {
        expect(passes).toBe((warmup + ticks) * (samples === coupled ? 3 : 1))
        return checkParcels(engine, 200, 1)
      },
      dispose() { engine.dispose() },
    }
  }
  for (let pair = 0; pair < 4; pair++) {
    const swap = pair % 2 === 1
    clearPartDiagnostics()
    globalThis.gc?.()
    const a = run(swap ? second : contacts, coupled)
    try {
      const b = run(swap ? contacts : second, local)
      try {
        for (let i = -warmup; i < ticks; i++) {
          if (Boolean(i % 2) === swap) { a.step(i); b.step(i) }
          else { b.step(i); a.step(i) }
        }
        const full = a.finish(), split = b.finish()
        for (let i = 0; i < full.length; i += 3) {
          const drift = Math.hypot(full[i]! - split[i]!, full[i + 1]! - split[i + 1]!, full[i + 2]! - split[i + 2]!)
          maxFinalDriftM = Math.max(maxFinalDriftM, drift)
        }
        expect(allPartDiagnostics()).toHaveLength(0)
      } finally { b.dispose() }
    } finally { a.dispose() }
  }
  // The two integration intervals can change the landing and acceleration.
  expect(maxFinalDriftM).toBeLessThan(.01)
  function stats(ms: number[]) {
    const { mean, p95 } = distribution(ms)
    ms.sort((a, b) => a - b)
    const middle = ms.length / 2
    return { median: (ms[middle - 1]! + ms[middle]!) / 2, mean, p95 }
  }
  console.log('1 soft of 200 at 120 Hz, ms/step', {
    samples: local.step.length, maxFinalDriftM, coupled: stats(coupled.step), local: stats(local.step),
    coupledSolver: stats(coupled.solver), localSolver: stats(local.solver),
  })
})

it('profile-demo', () => {
  const scene = demoProject(createPlcDemoScene(), 120)
  profileDemo(contacts, scene, engine => checkRun(engine, 'indexed'))
})

for (const batch of [false, true]) it.runIf(process.env.OIP_BEAMS === '1')(batch ? 'native-sensing' : 'native-beams', async () => {
  const beamModule = batch ? (await import('./sensorBatch')).sensorModule : (await import('./nativeBeam')).beamModule
  const first = await beamModule(), second = await beamModule()
  const summary = (ms: number[]) => ({ ...distribution(ms), p99: ms.slice().sort((a,b) => a-b)[Math.ceil(ms.length * 0.99)-1] })
  for (const [label, scene, ticks] of [
    ['demo', demoProject(createPlcDemoScene(), 120), 5400],
    ['factory', line(2000, 500, false), 600],
    ['large factory', line(10000, 2500, false), 120],
  ] as const) {
    clearPartDiagnostics()
    const expected: string[] = [], actual: string[] = []
    const baseline = timedRun(scene, 'indexed', [], second.contacts, expected, true)
    try {
      for (let i = 0; i < ticks + scene.simHz!; i++) baseline.step(-1)
      baseline.result()
    } finally { baseline.dispose() }
    const oracle = timedRun(scene, 'indexed', [], first.contacts, actual, !batch)
    try {
      const comparison = first.attach(oracle.world, true)
      try {
        for (let i = 0; i < ticks + scene.simHz!; i++) oracle.step(-1)
        for (let i = 0; i < expected.length; i++) expect(actual[i], label + ' tick ' + i).toBe(expected[i])
        expect(comparison.stats.native).toBeGreaterThan(0)
        console.log(label, comparison.stats)
        oracle.result()
      } finally { comparison.dispose() }
    } finally { oracle.dispose() }
    for (const reverse of [false, true]) {
      const module = reverse ? first : second
      const a: number[] = [], b: number[] = []
      const reference = timedRun(scene, 'indexed', a, reverse ? second.contacts : first.contacts, undefined, true)
      try {
        const candidate = timedRun(scene, 'indexed', b, module.contacts, undefined, !batch)
        try {
          const queries = module.attach(candidate.world, false)
          try {
            let referenceStart = 0, candidateStart = 0
            for (let i = -scene.simHz!; i < ticks; i++) {
              if (!i) {
                referenceStart = reference.world.phaseMs.behaviors
                candidateStart = candidate.world.phaseMs.behaviors
              }
              if (Boolean(i % 2) === reverse) { reference.step(i); candidate.step(i) }
              else { candidate.step(i); reference.step(i) }
            }
            expect(candidate.calls()).toBe(reference.calls())
            expect(candidate.result()).toEqual(reference.result())
            console.log(label, 'ms/step', {
              reference: summary(a), candidate: summary(b),
              referenceParts: (reference.world.phaseMs.behaviors - referenceStart) / ticks,
              candidateParts: (candidate.world.phaseMs.behaviors - candidateStart) / ticks,
            })
          } finally { queries.dispose() }
        } finally { candidate.dispose() }
      } finally { reference.dispose() }
    }
  }
})

it('drive surfaces', async () => {
  const second = await initContacts()
  for (const distinct of [false, true]) {
    const scene = drives(distinct)
    const entries: number[] = [], direct: number[] = []
    for (let pair = 0; pair < 4; pair++) {
      const reverse = pair % 2 === 1
      const a = timedRun(scene, 'indexed', entries, reverse ? second : contacts)
      try {
        // Compare the same ramp queue with only the slot binding disabled.
        Object.defineProperty(a.world['facets'], 'bindLinear', { value: () => undefined })
        const b = timedRun(scene, 'indexed', direct, reverse ? contacts : second)
        try {
          for (let i = -180; i < 900; i++) {
            if (Boolean(i % 2) === reverse) { a.step(i); b.step(i) }
            else { b.step(i); a.step(i) }
            if (i < 0) {
              const left = a.world['facets']['facetTable']!
              const right = b.world['facets']['facetTable']!
              if (!Buffer.from(left.buffer, left.byteOffset, left.byteLength)
                .equals(Buffer.from(right.buffer, right.byteOffset, right.byteLength))) {
                throw Error('Contact table mismatch at warmup step ' + i)
              }
            }
          }
          expect(b.world['bus'].plan['linear'].filter(Boolean)).toHaveLength(scene.scene.parts.length)
          expect(b.result()).toEqual(a.result())
        } finally { b.dispose() }
      } finally { a.dispose() }
    }
    console.log(distinct ? '500 distinct ramps' : '500 shared ramps', 'ms/step', {
      entries: distribution(entries), direct: distribution(direct),
    })
  }
})

it('kinematic-batch', async () => {
  const second = await initContacts()
  function instrument(module: typeof contacts) {
    const stats = { calls: 0, targets: 0, largest: 0 }
    const port = Object.create(module, { targets: { value(world: number, count: number) {
      stats.calls++
      stats.targets += count
      stats.largest = Math.max(stats.largest, count)
      return module.targets(world, count)
    } } }) as typeof contacts
    return { stats, port }
  }
  expect(contacts.targets).toBeTypeOf('function')
  for (const scenario of cases.filter(c => c.motion || c.label === 'demo')) {
    const scene = scenario.project()
    const ticks = scenario.motion ? 2400 : 5400
    for (const reverse of [false, true]) {
      clearPartDiagnostics()
      // Hide just the batch binding. Both runs use identical indexed component plans.
      const direct = instrument(reverse ? second : contacts)
      const grouped = instrument(reverse ? contacts : second)
      const a: number[] = [], b: number[] = []
      const single = timedRun(scene, 'indexed', a, direct.port)
      try {
        Object.defineProperty(single.world['rigDriver']['targets'], 'batch', { value: false })
        const batch = timedRun(scene, 'indexed', b, grouped.port)
        try {
          let startA = 0, startB = 0
          for (let i = -scene.simHz!; i < ticks; i++) {
            if (!i) { startA = single.drives(); startB = batch.drives() }
            if (Boolean(i % 2) === reverse) { single.step(i); batch.step(i) }
            else { batch.step(i); single.step(i) }
          }
          expect(batch.result()).toEqual(single.result())
          expect(direct.stats.largest).toBe(1)
          expect(grouped.stats.targets).toBe(direct.stats.targets)
          expect(grouped.stats.calls).toBeLessThan(direct.stats.calls)
          expect(grouped.stats.largest).toBeLessThanOrEqual(256)
          console.log(scenario.label, 'ms/step', {
            single: distribution(a), batch: distribution(b),
            singleDrive: (single.drives() - startA) / ticks, batchDrive: (batch.drives() - startB) / ticks,
          })
        } finally { batch.dispose() }
      } finally { single.dispose() }
    }
  }
})

it('native checkpoint restore', () => {
  const project = line(200, 30, false)
  const parts = project.scene.parts.filter(p => p.type === 'part' && p.packageId !== kinds[1])
  for (const p of parts) if (p.type === 'part' && p.packageId === kinds[0]) p.params.runTag = ''
  const engine = new SimulationEngine(contacts, { ...project.scene, parts, packages }, { hz: 60, recordInputs: true })
  try {
    for (let i = 0; i < 600; i++) engine.step()
    expect(engine.world.frame().count).toBe(30)
    const replay = engine.checkpoint()
    const native = engine.nativeCheckpoint()
    if (!native) throw Error('Expected a fixed conveyor line')
    try {
      const times: number[][] = [[], []]
      for (let pass = 0; pass < 6; pass++) {
        const hashes: number[] = []
        const expected = engine.world.stateHash()
        for (const mode of pass % 2 ? [1, 0] : [0, 1]) {
          const start = performance.now()
          const branch = mode ? native.restore() : resumeCheckpoint(contacts, replay)
          const elapsed = performance.now() - start
          try {
            if (pass) times[mode]!.push(elapsed)
            expect(branch.world.stateHash()).toBe(expected)
            if (mode) expect(branch.world.phaseMs.solver).toBe(0)
            for (let i = 0; i < 60; i++) branch.step()
            hashes.push(branch.world.stateHash())
          } finally { branch.dispose() }
        }
        expect(hashes[1]).toBe(hashes[0])
      }
      console.log('Restore ms, 600 steps, 100 conveyors, 30 boxes', {
        replay: distribution(times[0]!), native: distribution(times[1]!),
      })
    } finally { native.dispose() }
  } finally { engine.dispose() }
})
