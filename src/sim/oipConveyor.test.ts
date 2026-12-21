import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { createGeometryBuilder } from '../core/geometry/geometryBuilder'
import { rigSurface } from '../core/geometry/rigSurface'
import { partDiagnosticsFor } from '../core/parts/partDiagnostics'
import { rigJointsJson, type PackageManifest, type RigGeometry, type RigSurfaceShape } from '../core/parts/partPackage'
import { clearPackages } from '../core/parts/partRegistry'
import { compilePartScript } from '../core/parts/partScript'
import { validatePartPackage } from '../core/parts/partValidate'
import { rigRestExtent } from '../core/rig/rigExtent'
import { rigLinkEmitsBody } from '../core/rig/rigLinkBody'
import { SCENE_VERSION, type SceneJSON, type SdkPart, type SdkPartParams } from '../core/types'
import { buildPackage, manifestOfPackage } from './buildPackage'
import { runComponentTrial } from './componentTrial'
import initContacts from './contactModule'
import { compiledComponents } from './embeddedBehavior'
import { SimulationEngine } from './engine'
import { accumulation, accumulationScene } from './fixtures/oipConveyor'
import { lanes } from './fixtures/oipPilots'
import { settleIdlePose } from './idlePose'
import { resumeCheckpoint } from './reproduce'
import { shippedBehavior } from './shippedParts.node'
import { validatePart } from './validatePart'
import { SimWorld } from './world'

const contacts = await initContacts()
afterEach(() => clearPackages())

it.each(['indexed', 'reference'] as const)('turns the powered deck and its cargo with a parent joint (%s)', signalMode => {
  const pkg = buildPackage({
    id: 'test.rotating', name: 'Rotating deck',
    conveyor: { surface: 'belt', speedParam: 'speed' },
    geometry: { kind: 'rig', links: [
      { name: 'deck', parent: 'pivot', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true },
      { name: 'pivot', shape: { kind: 'frame' }, offset: [0, 0, 0] },
    ], joints: [{ name: 'turn', type: 'revolute', link: 'pivot', axis: [0, 1, 0], min: 0, max: 2 }] },
  }, `oip Rotating {
    input rotate: bool = "Rotate";
    input run: bool = "Run";
    param speed: number = 0.5;
    component surfaceDrive { runTagParam: "run", speedParam: "speed" };
    joint "turn" = move(rotate, 1.5707963267948966, 0.5);
  }`)
  const world = new SimWorld(contacts, { version: SCENE_VERSION, packages: [pkg], parts: [
    { type: 'part', id: 'table', packageId: pkg.id, position: [0, 1, 0], rotationY: Math.PI / 2, params: {} },
  ] }, { hz: 100, signalMode })
  try {
    world.setBehaviorDrivenTags(['Rotate', 'Run'])
    world.setBehaviorInputTags({ Rotate: false, Run: true })
    for (let i = 0; i < 10; i++) world.step()
    world.setBehaviorInputTags({ Rotate: true, Run: true })
    for (let i = 0; i < 60; i++) world.step()
    const entry = world['bus'].behaviors[0]!.conveyorEntries![0]!
    if (entry.kind !== 'linear') throw Error('Expected a linear drive')
    expect(entry.vx).toBeCloseTo(-0.5, 6)
    expect(entry.vz).toBeCloseTo(0, 6)
    world.spawnBoxAt(0, 1.1, 0, 0.1, 0.1, 0.1)
    for (let i = 0; i < 100; i++) world.step()
    const [x, y, z] = world.frame().positions
    expect(x).toBeLessThan(-0.3)
    expect(y).toBeCloseTo(1.1, 2)
    expect(z).toBeCloseTo(0, 2)
  } finally { world.dispose() }
})

it('checks the conveyor sequence, output ownership and located rig diagnostics', () => {
  const pkg = accumulation('oip')
  const manifest = manifestOfPackage(pkg)
  expect(manifest.geometry).toMatchObject({ links: [{ name: 'eye' }, { name: 'led' }] })
  const sequence = JSON.parse(readFileSync('examples/oip-script/accumulation-conveyor/sequence.json', 'utf8'))
  const trial = runComponentTrial(contacts, pkg, sequence)
  expect(trial.failures).toEqual([])
  const local = buildPackage(manifest, pkg.behavior.replace('previous(occupied)', 'previous(running)'))
  expect(() => runComponentTrial(contacts, local, [{ inputs: { Running: true } }])).toThrow('Unknown input Running')
  for (const [from, to, code] of [
    ['"eye"', '"missing"', 'unknown_beam'],
    ['"led"', '"missing"', 'unknown_lamp'],
    ['"permit"', '"travel"', 'type_mismatch'],
    ['write permit =', 'write occupied =', 'duplicate'],
    ['speedParam:', 'speeedParam:', 'unknown_name'],
  ]) {
    const result = validatePart(manifest, pkg.behavior.replace(from!, to!))
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code, line: expect.any(Number), column: expect.any(Number) }))
    expect(result.package).toBeUndefined()
  }
})

function sample(run: SimulationEngine) {
  const { world } = run
  const frame = world.frame()
  return { tags: { ...world.behaviorTagWrites() }, lamp: frame.lamps?.belt0?.led, x: frame.positions[0], y: frame.positions[1] }
}

function crossing(authoring: 'oip' | 'sdk', signalMode: 'reference' | 'indexed' = 'indexed') {
  const run = new SimulationEngine(contacts, accumulationScene(authoring, 2, 1), { hz: 60, signalMode })
  try {
    const samples = []
    run.input({ type: 'setDrivenTags', tags: ['Release'] })
    for (let i = 0; i < 240; i++) {
      if (i === 0 || i === 190) run.input({ type: 'setTags', tags: { Release: i === 190 } })
      run.step()
      samples.push(sample(run))
    }
    if (signalMode === 'indexed') {
      const bus = run.world['bus']
      const i = bus.behaviors.findIndex(r => r.partId === 'belt0')
      expect(bus.plan.instruction(i)).toBeLessThan(0)
      expect(compiledComponents(bus.behaviors[i]!.handle)?.map(op => op.kind)).toEqual(['presence', 'surfaceDrive', 'logic'])
    }
    expect(partDiagnosticsFor('belt0')).toEqual([])
    expect(run.world.physicsErrors.steps).toBe(0)
    return samples
  } finally { run.dispose() }
}

it('stops real cargo at the eye, lets the empty lane run and releases the held case', () => {
  const samples = crossing('oip')
  const held = samples[175]!
  expect(held).toMatchObject({ lamp: true, tags: {
    Occupied0: true, Running0: false, Permit0: false, Occupied1: false, Running1: true, Permit1: true,
  } })
  expect(held.x).toBeGreaterThan(0.63)
  expect(held.x).toBeLessThan(0.84)
  expect(held.y).toBeCloseTo(0.85, 2)
  expect(held.x).toBeCloseTo(samples[189]!.x!, 4)
  expect(held.tags.Travel0).toBe(samples[189]!.tags.Travel0)
  expect(samples.some(s => s.tags.Pulse0)).toBe(true)
  expect(samples[239]!.x).toBeGreaterThan(held.x! + 0.23)
  expect(samples[239]!.tags.Occupied0).toBe(false)
  expect(crossing('oip', 'reference')).toEqual(samples)
})

it('keeps drive speed and encoder travel on a live edit, then restores local feedback and cargo motion', () => {
  const scene = accumulationScene('oip', 1, 1)
  const pkg = scene.packages![0]!
  const edit = buildPackage(manifestOfPackage(pkg), pkg.behavior.replace('release ||', '(enable && release) ||'))
  const run = new SimulationEngine(contacts, scene, { hz: 60, recordInputs: true })
  const copies: SimulationEngine[] = []
  try {
    run.input({ type: 'setDrivenTags', tags: ['Enable', 'Release'] })
    run.input({ type: 'setTags', tags: { Enable: true, Release: false } })
    for (let i = 0; i < 50; i++) run.step()
    const group = run.world['partGroups'].get('belt0')!
    const before = sample(run).tags.Travel0 as number
    const { id, behavior, sdk } = edit
    run.input({ type: 'reloadPackage', pkg: { id, behavior, sdk } })
    run.step()
    expect(run.world['partGroups'].get('belt0')).toBe(group)
    expect(sample(run).tags.Travel0).toBeCloseTo(before + 0.5 / 60, 7)
    for (let i = 0; i < 140 && !sample(run).tags.Occupied0; i++) run.step()
    expect(sample(run).tags).toMatchObject({ Occupied0: true, Permit0: true })
    const point = run.nativeCheckpoint(reason => { throw Error(JSON.stringify(reason)) })!
    try { copies.push(point.restore()) } finally { point.dispose() }
    copies.push(resumeCheckpoint(contacts, run.checkpoint()))
    for (let i = 0; i < 65; i++) {
      for (const engine of [run, ...copies]) {
        if (i === 18) engine.input({ type: 'setTags', tags: { Enable: true, Release: true } })
        engine.step()
      }
      if (i === 15) expect(sample(run).tags.Running0).toBe(false)
      for (const copy of copies) {
        expect(sample(copy)).toEqual(sample(run))
        expect(copy.world.componentState()).toBe(run.world.componentState())
      }
    }
    expect(sample(run).tags.Running0).toBe(true)
  } finally {
    for (const copy of copies) copy.dispose()
    run.dispose()
  }
})

describe('oip devices', () => {
  function pilot(name: string) {
    const dir = 'examples/oip-script/' + name + '/'
    const rig: PackageManifest = JSON.parse(readFileSync(dir + 'manifest.json', 'utf8'))
    const source = readFileSync(dir + 'behavior.oips', 'utf8')
    return { rig, source }
  }

  const eye = pilot('diffuse-sensor')
  const blade = pilot('blade-stop')

  const bank: PackageManifest = {
    id: 'test.indicator', name: 'Indicator',
    geometry: { kind: 'rig', joints: [], links: [
      { name: 'go', offset: [0, 0, 0], shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, lamps: [{ emissive: [0, 1, 0] }] },
      { name: 'stop', offset: [0, 0.2, 0], shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, lamps: [{ emissive: [1, 0, 0] }] },
    ] },
  }

  const bankSource = `oip Indicator {
    input command: int = "Mask";
    param pattern: number = 1 { bits: 2 };
    param alternate: number = 2;
    component lampBank { tagParam: "command", maskParam: "pattern", lamps: ["go", "stop"], testSeconds: 0.4 };
  }`

  it('checks a named lamp bank against its rig and a numeric trial input', () => {
    expect(validatePart(bank, bankSource.replace('"go"', '"unknown"')).diagnostics).toContainEqual(
      expect.objectContaining({ code: 'unknown_lamp', line: 5 }))
    const pkg = buildPackage(bank, bankSource)
    const trial = runComponentTrial(contacts, pkg, [
      { expect: { 'lamps.go': true, 'lamps.stop': false, 'values.pattern': 1 } },
      { inputs: { Mask: -2 }, expect: { 'lamps.go': false, 'lamps.stop': true, 'values.pattern': 2 } },
      { expect: { 'lamps.go': true, 'lamps.stop': false, 'values.pattern': 1 } },
    ])
    expect(trial.failures).toEqual([])
  })

  it('finishes a lamp test on its original tick when the pattern binding changes', () => {
    const pkg = buildPackage(bank, bankSource)
    const edit = buildPackage(bank, bankSource.replace('"pattern"', '"alternate"'))
    const sim = new SimulationEngine(contacts, { version: SCENE_VERSION, packages: [pkg], parts: [
      { type: 'part', packageId: pkg.id, id: 'lamp', position: [0, 1, 0], rotationY: 0, params: {} },
    ] }, { hz: 60 })
    try {
      sim.step()
      sim.world.usePart('lamp')
      for (let i = 0; i < 15; i++) sim.step()
      const { id, sdk, behavior } = edit
      sim.input({ type: 'reloadPackage', pkg: { id, sdk, behavior } })
      sim.step()
      expect(sim.world.frame().lamps?.lamp).toEqual({ go: true, stop: true })
      for (let i = 0; i < 10; i++) sim.step()
      expect(sim.world.frame().lamps?.lamp).toEqual({ go: false, stop: true })
    } finally { sim.dispose() }
  })

  it('binds rig names to each manifest even when two parts share compiled source', () => {
    for (const [device, kind, name] of [
      [eye, 'beam', 'lens'], [eye, 'lamp', 'led'], [blade, 'joint', 'raise'],
    ] as const) {
      const { source, rig } = device
      const compiled = compilePartScript(source)
      const valid = validatePart(rig, source)
      expect(valid.diagnostics).toEqual([])
      expect(valid.package?.sdk?.level).toBeGreaterThanOrEqual(53)
      const bad: PackageManifest = JSON.parse(JSON.stringify(rig).replaceAll('"' + name + '"', '"other"'))
      const at = source.indexOf('"' + name + '"')
      const line = source.slice(0, at).split('\n').length
      const column = at - source.lastIndexOf('\n', at)
      expect(validatePart(bad, source).diagnostics).toContainEqual({
        kind: 'rig', code: 'unknown_' + kind, line, column, message: expect.stringContaining(name),
      })
      expect(compilePartScript(source)).toBe(compiled)
      expect(validatePart(rig, source).ok).toBe(true)
    }
  })

  it('poses the blade at rest and lets Use toggle it without changing the authored setting', () => {
    const { rig, source } = blade
    const pkg = validatePart(rig, source).package!
    expect(pkg).toMatchObject({ interactive: true, useParam: 'active', params: { tag: { autoWhenDriven: true } } })
    const joints = rigJointsJson(rig.geometry)
    const params = { active: true }
    expect(settleIdlePose(source, params, 0, undefined, joints)?.joints.raise).toBeCloseTo(0.09)
    expect(settleIdlePose(source, params, 1, undefined, joints)?.joints.raise).toBeCloseTo(0)
    expect(params.active).toBe(true)
    expect(settleIdlePose(eye.source, {})).toBeNull()
  })

  it('reports the moving blade position through a REAL tag in metres, including when settled', () => {
    const source = blade.source.replace('input tag:', 'output height: real = "Height";\n  input tag:')
      .replace(/}\s*$/, '  write height = position("raise");\n}')
    const result = validatePart(blade.rig, source)
    expect(result.diagnostics).toEqual([])
    const samples = [
      { start: false, steps: 1, y: 0 }, { start: true, steps: 4, y: 0.04 },
      { start: true, steps: 5, y: 0.09 }, { start: true, steps: 10, y: 0.09 },
      { start: false, steps: 3, y: 0.06 }, { start: false, steps: 6, y: 0 },
    ]
    const trial = runComponentTrial(contacts, result.package!, samples.map(({ start, steps, y }) => ({
      steps, inputs: { Raise: start }, expect: { 'joints.raise': y, 'tags.Height': y },
    })))
    expect(trial.failures).toEqual([])
  })

  it('holds a box against a raised blade stop, reads both sensors and releases it on Hold clear', () => {
    const shipped = (name: string) => {
      const manifest: PackageManifest = JSON.parse(readFileSync(`examples/parts/${name}/rig.json`, 'utf8'))
      return buildPackage(manifest, shippedBehavior(name))
    }
    const conveyor = shipped('roller-conveyor')
    const box = shipped('box')
    const sensor = buildPackage(eye.rig, eye.source)
    const stop = buildPackage(blade.rig, blade.source)
    const sim = new SimulationEngine(contacts, {
      version: SCENE_VERSION,
      packages: [conveyor, box, sensor, stop],
      parts: [
        { type: 'part', packageId: conveyor.id, id: 'lane0', position: [0, 0.75, 0], rotationY: 0,
          params: { length: 8, width: 0.6, speed: 0.5, fpmUnits: false, accelTime: 0, leftGuard: false, rightGuard: false } },
        { type: 'part', packageId: box.id, id: 'box0', position: [-1.2, 0.85, 0], rotationY: 0,
          params: { length: 0.2, width: 0.2, height: 0.2 } },
        { type: 'part', packageId: sensor.id, id: 'eye', position: [-0.12, 0.75, -0.5], rotationY: 0,
          params: { maxRange: 1, normallyClosed: true, tag: 'Clear' } },
        { type: 'part', packageId: sensor.id, id: 'filter', position: [-0.12, 0.75, 0.5], rotationY: Math.PI,
          params: { maxRange: 1, mark: 'wrapped', tag: 'Wrapped' } },
        { type: 'part', packageId: stop.id, id: 'stop', position: [0, 0.75, 0], rotationY: 0,
          params: { width: 0.6, tag: 'Hold' } },
      ],
    }, { hz: 60 })
    const read = () => {
      const { joints, lamps, beamHits, positions } = sim.world.frame()
      return {
        x: positions[0]!, height: joints!.stop!.raise!,
        led: lamps!.eye!.led, lens: beamHits!.eye!.lens!, opposite: beamHits!.filter!.lens!,
        tags: sim.world.behaviorTagWrites(),
      }
    }
    try {
      sim.input({ type: 'setDrivenTags', tags: ['Hold'] })
      const trace = []
      for (let step = 0; step < 360; step++) {
        if (step === 0 || step === 210) sim.input({ type: 'setTags', tags: { Hold: step === 0 } })
        sim.step()
        trace.push(read())
        if (step === 160 || step === 209) {
          const cargo = sim.world.frame().ids[0]!
          expect(sim.world.cargoContacts().get(cargo)).toContain('stop (collider)')
        }
      }
      expect(trace[0]).toMatchObject({ led: false, lens: { hit: false }, tags: { Clear: true } })
      for (const at of [160, 209]) {
        const held = trace[at]!
        expect(held).toMatchObject({ led: true, lens: { hit: true }, opposite: { hit: true }, tags: { Clear: false, Wrapped: false } })
        expect(held.height).toBeCloseTo(0.09, 6)
        expect(held.x).toBeCloseTo(-0.115, 2)
      }
      expect(trace[359]).toMatchObject({ height: 0, led: false, lens: { hit: false }, tags: { Clear: true } })
      expect(trace[359]!.x).toBeGreaterThan(0.8)
      expect(sim.world.physicsErrors.steps).toBe(0)
    } finally { sim.dispose() }
  })
})

describe('oip roller', () => {
  const read = (file: string) => readFileSync('examples/oip-script/roller-conveyor/' + file, 'utf8')
  const manifest = JSON.parse(read('manifest.json'))
  const source = read('behavior.oips')
  const roller = buildPackage(manifest, source)

  it('projects the leading corner onto either skew direction for all four quadrants of case yaw', () => {
    const sequence = JSON.parse(read('sequence.json'))
    expect(runComponentTrial(contacts, roller, sequence).failures).toEqual([])
    for (const skew of [-15, 15]) {
      const angle = skew * Math.PI / 180
      const checks = []
      for (const yaw of [-130, -50, 40, 140]) {
        // Project the two half-extents analytically, independent of the corner loop.
        const relative = yaw * Math.PI / 180 - angle
        const reach = 0.2 * Math.abs(Math.cos(relative)) + 0.1 * Math.abs(Math.sin(relative))
        const z = 0.25
        const x = (1 - reach + z * Math.sin(angle)) / Math.cos(angle)
        for (const offset of [-0.01, 0.01]) checks.push({
          params: { skew }, inputs: { Tracked: true, CaseX: x + offset, CaseZ: z, CaseYaw: yaw },
          expect: { 'tags.DrivePermit': offset < 0 },
        })
      }
      expect(runComponentTrial(contacts, roller, checks).failures).toEqual([])
    }
  })

  function lane(catalog = false): SceneJSON {
    const base = lanes(1, -0.55, 0.5)
    const bed = catalog ? base.packages![0]! : roller
    const settings: SdkPartParams = catalog
      ? { fpmUnits: false, speedAt30: 0.5, accelTime: 0.1, decelTime: 0.1, runTag: 'Run', runningTag: 'Running', encoderTag: 'Travel' }
      : { caseLength: 0.2, stopAt: 0.3 }
    return {
      version: base.version, packages: [bed, base.packages![1]!],
      parts: [
        { type: 'part', id: 'bed', packageId: bed.id, position: [0, 0.75, 0], rotationY: 0,
          params: { speed: 0.5, skew: 10, ...settings } },
        base.parts[1]!,
      ],
    }
  }

  function rollerSample(engine: SimulationEngine) {
    const { positions } = engine.world.frame()
    const { Running, Travel } = engine.world.behaviorTagWrites()
    return { x: positions[0]!, z: positions[2]!, running: Running, travel: Travel }
  }

  function rollerCrossing(signalMode: 'indexed' | 'reference', commands?: boolean[]) {
    const engine = new SimulationEngine(contacts, lane(!!commands), { hz: 60, signalMode })
    try {
      const gates: boolean[] = []
      const samples = []
      engine.input({ type: 'setDrivenTags', tags: commands ? ['Run'] : ['Tracked', 'CaseX', 'CaseZ', 'Release'] })
      for (let i = 0; i < 190; i++) {
        const { x, z } = rollerSample(engine)
        // The catalog drive receives the same one-step-delayed command as runFrom.
        if (commands) engine.input({ type: 'setTags', tags: { Run: commands[i - 1] ?? false } })
        else engine.input({ type: 'setTags', tags: { Tracked: true, CaseX: x, CaseZ: z, Release: i >= 145 } })
        engine.step()
        if (!commands) gates.push(engine.world.behaviorTagWrites().DrivePermit === true)
        samples.push(rollerSample(engine))
      }
      expect(partDiagnosticsFor('bed')).toEqual([])
      expect(engine.world.physicsErrors.steps).toBe(0)
      return { samples, gates }
    } finally { engine.dispose() }
  }

  it('holds a tracked box on skewed rollers and matches catalog motion through release', () => {
    const { samples, gates } = rollerCrossing('indexed')
    const held = samples[120]!
    expect(held.running).toBe(false)
    expect(held.x).toBeGreaterThan(0.12)
    expect(held.x).toBeLessThan(0.28)
    expect(held.z).toBeLessThan(-0.08)
    expect(samples[144]!.travel).toBe(held.travel)
    expect(samples[189]!.x).toBeGreaterThan(held.x + 0.25)
    expect(rollerCrossing('reference')).toEqual({ samples, gates })
    expect(rollerCrossing('indexed', gates).samples).toEqual(samples)
  })

  it('edits a function on a moving bed and replays the new stop margin without losing encoder travel', () => {
    const engine = new SimulationEngine(contacts, lane(), { hz: 60, recordInputs: true })
    const copies: SimulationEngine[] = []
    try {
      engine.input({ type: 'setDrivenTags', tags: ['Tracked', 'Release'] })
      engine.input({ type: 'setTags', tags: { Tracked: true, Release: false } })
      for (let i = 0; i < 40; i++) engine.step()
      const before = rollerSample(engine)
      const group = engine.world['partGroups'].get('bed')!
      expect(before.travel).toBeGreaterThan(0.2)
      expect(group).toBeDefined()
      const edit = buildPackage(manifest, source.replace('return reach;', 'return reach + 0.25;'))
      expect(engine.world.behaviorTagWrites().DrivePermit).toBe(true)
      engine.input({ type: 'reloadPackage', pkg: { id: edit.id, behavior: edit.behavior, sdk: edit.sdk } })
      engine.step()
      expect(engine.world['partGroups'].get('bed')).toBe(group)
      expect(engine.world.behaviorTagWrites().DrivePermit).toBe(false)
      expect(rollerSample(engine).travel).toBeGreaterThan(before.travel as number)
      const point = engine.nativeCheckpoint(reason => { throw Error(JSON.stringify(reason)) })!
      try { copies.push(point.restore()) } finally { point.dispose() }
      copies.push(resumeCheckpoint(contacts, engine.checkpoint()))
      for (let tick = 0; tick < 45; tick++) {
        for (const run of [engine, ...copies]) {
          if (tick === 20) run.input({ type: 'setTags', tags: { Tracked: true, Release: true } })
          run.step()
        }
        if (tick === 15) expect(rollerSample(engine).running).toBe(false)
        for (const copy of copies) {
          expect(rollerSample(copy)).toEqual(rollerSample(engine))
          expect(copy.world.componentState()).toBe(engine.world.componentState())
        }
      }
      expect(rollerSample(engine).running).toBe(true)
    } finally {
      for (const copy of copies) copy.dispose()
      engine.dispose()
    }
  })
})

describe('oip surface', () => {
  const read = (file: string) => readFileSync('examples/oip-script/profile-rail/' + file, 'utf8')
  const manifest: PackageManifest = JSON.parse(read('manifest.json'))
  const source = read('behavior.oips')
  const pkg = buildPackage(manifest, source)
  const rig = pkg.geometry as RigGeometry
  const g = createGeometryBuilder()

  function shape(name: string) {
    const link = rig.links.find(l => l.name === name)!
    if (link.shape.kind !== 'surface') throw Error('Expected a surface on ' + name)
    return link.shape
  }

  it('resizes a swept profile and a row of extrusions with the same paths as the SDK', () => {
    const profile = [[0.04,0],[0.028,0.028],[0,0.04],[-0.028,0.028],[-0.04,0],
      [-0.028,-0.028],[0,-0.04],[0.028,-0.028]] as const
    const rails = shape('rails')
    for (const params of [{ span: 2, radius: 0.45, height: 1.1 }, { span: 3, radius: 0.8, height: 1.35 }]) {
      const { span, radius, height } = params
      const path = g.sweptPath([[span + 0.08,0,0],[90,radius,0],[0.73,0,0]])
      const rail = rigSurface(rails, params)
      expect(rail.desc).toEqual(g.sweep(profile, path, { caps: true }))
      expect(rigSurface(rails, { ...params, height: 1.9 })).toBe(rail)
      expect(rigSurface(shape('uprights'), params).max[1]).toBeCloseTo(height - 0.06)
      expect(rigSurface(shape('toeBoard'), params).min[0]).toBeCloseTo(-span / 2)
      const bounds = rigRestExtent(rig, params)!
      expect(bounds.min[2]).toBeCloseTo(-radius - 0.75)
      expect(bounds.max[0]).toBeCloseTo(span / 2 + radius + 0.1)
      expect(bounds.max[1]).toBeCloseTo(height)
    }
    expect(() => rigSurface(rails, { span: -1 })).toThrow(/row/)
    expect(rigSurface(shape('brace'), {}).desc.indices.length).toBe(24)
  })

  it('keeps surfaces out of collision and regenerates their recipes on source edits', () => {
    expect(rig.links.filter(link => rigLinkEmitsBody(link, {})).map(link => link.name)).toEqual([
      'leftPlate', 'rightPlate', 'endPlate', 'middlePlate',
    ])
    const saved = manifestOfPackage(pkg)
    expect(saved.geometry).toEqual(manifest.geometry)
    expect(buildPackage(saved, source).geometry).toEqual(rig)
    expect(runComponentTrial(contacts, pkg, JSON.parse(read('sequence.json'))).failures).toEqual([])
  })

  it.each(['reloadPackage', 'update'] as const)('keeps cargo contacts through a profile edit via %s only within the same bounds', type => {
    const script = `oip Deck {
      param span: number = 1;
      geometry {
        box "plate" (2,0.1,1) at (0,0.45,0);
        extrude "rib" ((0,0),(span,0),(span,0.03),(0,0.03)) from -0.1 to 0.1;
      }
    }`
    const base = lanes(1, 0, 0)
    const box = base.parts.find(p => p.id === 'box0')! as SdkPart
    const scene = (text: string): SceneJSON => ({
      version: SCENE_VERSION, packages: [buildPackage(manifest, text), base.packages!.find(p => p.id === box.packageId)!],
      parts: [
        { type: 'part', packageId: manifest.id, id: 'deck', params: { span: 1.2 }, position: [0, 0, 0], rotationY: 0 },
        { ...box, position: [0, 0.8, 0] },
      ],
    })
    const run = new SimulationEngine(contacts, scene(script), { hz: 60 })
    try {
      const group = () => run.world['partGroups'].get('deck')!
      const edit = (text: string) => {
        const next = scene(text)
        if (type === 'reloadPackage') run.input({ type, pkg: next.packages![0]! })
        else run.input({ type, scene: next, syncPackages: true })
        run.step()
      }
      for (let i = 0; i < 100; i++) run.step()
      const id = run.world.frame().ids[0]!
      expect(run.world.cargoContacts().get(id)).toContain('deck')
      const original = group()
      const tapered = script.replace('(span,0.03)', '(span - 0.1,0.03)')
      edit(tapered)
      expect(group()).toBe(original)
      expect(group().rigs![0]!.pkg.behavior).toBe(tapered)
      expect(run.world.cargoContacts().get(id)).toContain('deck')
      // This keeps the default size but changes it on a nondefault placement.
      const shortened = tapered.replace('(span,0)', '(1,0)')
      edit(shortened)
      const rebuilt = group()
      expect(rebuilt).not.toBe(original)
      edit(shortened.replace('(2,0.1,1)', '(2,0.08,1)'))
      expect(group()).not.toBe(rebuilt)
    } finally { run.dispose() }
  })

  it('checks vertex and UV data before accepting a triangle mesh into the rig', () => {
    const command = 'mesh "face" ((0,0,0),(1,0,0),(0,1,0)) triangles ((0,1,2)) uv ((0,0),(1,0),(0,1));'
    const build = (mesh: string) => validatePart(manifest, 'oip Test { geometry {\n' + mesh + '\n} }')
    const result = build(command)
    expect(result.diagnostics).toEqual([])
    const part = result.package!
    const surface = (part.geometry as RigGeometry).links[0]!.shape as RigSurfaceShape
    expect(rigSurface(surface, {}).desc).toEqual({ positions: [0,0,0,1,0,0,0,1,0], indices: [0,1,2], uvs: [0,0,1,0,0,1] })
    for (const bad of [
      command.replace('(0,1,2)', '(0,1,3)'), command.replace('(0,1,0)', '(2,0,0)'),
      'extrude "plate" ((0,0),(2,1),(0,2),(1,0)) from 0 to 0.1;',
    ]) {
      const error = build(bad)
      expect(error.package).toBeUndefined()
      expect(error.diagnostics).toContainEqual(expect.objectContaining({ line: 2 }))
    }
    const malformed = { ...surface, recipe: { ...surface.recipe, triangles: [[0, 1, -1]] } }
    const geometry = { kind: 'rig', joints: [], links: [{ name: 'face', offset: [0,0,0], shape: malformed }] }
    expect(validatePartPackage({ ...part, geometry })).toContainEqual(expect.objectContaining({ field: 'geometry.links[0].shape.recipe' }))
  })
})
