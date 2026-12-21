import { expect, it } from 'vitest'
import { motionTrig } from '../core/motionTrig'
import { compileComponents } from '../core/parts/componentProgram'
import type { PackageManifest } from '../core/parts/partPackage'
import { compilePartScript, instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { runComponentTrial } from './componentTrial'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'
import { resumeCheckpoint } from './reproduce'
import { validatePart } from './validatePart'
import { SimWorld } from './world'

const contacts = await initContacts()
const manifest: PackageManifest = {
  id: 'test.oip-script', name: 'Cycle',
  geometry: { kind: 'rig', links: [
    { name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0, 0] },
  ], joints: [] },
}
const source = `// Test cycle
oip Cycle {
  input start: bool = "Start";
  output busy: bool = "Busy";
  output cycles: dint = "Cycles";
  param delay: number = 0.1;
  param enabled: bool = true;
  state count: number = 0;
  edge fire = rising(start);
  timer done = after(delay, in(run));
  machine idle {
    idle -> run when fire && enabled;
    run -> idle when done;
  }
  next count = fire ? count + 1 : count;
  write busy = in(run);
  write cycles = count;
}`

it('preserves source and returns located diagnostics for a bad save', () => {
  const good = '\ufeff  ' + source.replace('Test cycle', 'Date.now() and ctx.params.unknown')
  const pkg = buildPackage(manifest, good)
  expect(pkg.behavior).toBe(good)
  expect(pkg.params.cycles).toMatchObject({ type: 'tag', dir: 'out', stType: 'DINT', default: 'Cycles' })
  const bad = good.replace('write cycles = count;', 'write cycles = nope;')
  for (const eol of ['\n', '\r\n', '\r']) {
    expect(validatePart(manifest, bad.replaceAll('\n', eol))).toMatchObject({
      ok: false, diagnostics: [{ kind: 'load', code: 'unknown_name', message: expect.stringContaining('nope'), line: 17, column: 18 }],
    })
  }
  expect(validatePart(manifest, source.replace('write busy = in(run)', 'write busy = 42'))).toMatchObject({
    ok: false, diagnostics: [{ kind: 'load', code: 'type_mismatch', message: expect.stringMatching(/boolean/i), line: 16 }],
  })
  expect(validatePart(manifest, source.replace('write cycles = count', 'write cycles = Math.random()')).ok).toBe(false)
  expect(validatePart(manifest, good).ok).toBe(true)
})

it('bounds the Wasm parser and recovers after a deeply nested expression', () => {
  const nested = '('.repeat(5000) + 'count' + ')'.repeat(5000)
  expect(compilePartScript(source.replace('cycles = count;', 'cycles = ' + nested + ';'))).toMatchObject({
    code: 'limit', error: expect.stringMatching(/nesting/i),
  })
  expect(compilePartScript('oip Big {' + ' '.repeat(4 * 1024 * 1024) + '}')).toMatchObject({ code: 'limit', error: expect.stringMatching(/4 MiB/) })
  expect(compilePartScript(source + '\n').error).toBe('')
})

it('binds constants and tags once per placement and rejects invalid overrides', () => {
  const { def } = instantiatePartScript(source)
  const bind = (overrides: Record<string, string | number | boolean>) =>
    compileComponents(def!, resolvePartParams(def!.params, overrides), name => name.toUpperCase())
  expect(() => bind({ delay: 0 })).toThrow(/positive/)
  expect(() => bind({ enabled: 1 })).toThrow(/boolean/)
  expect(() => bind({ cycles: 'busy' })).toThrow(/Conflicting/)
  expect(() => compileComponents(def!, resolvePartParams(def!.params, { start: 'constructor' }), x => x)).toThrow(/Invalid/)
  expect(bind({ start: 'Other' })![0]).toMatchObject({ inputs: [{ tag: 'OTHER', type: 'BOOL' }] })
  expect(bind({})![0]).toMatchObject({ inputs: [{ tag: 'START', type: 'BOOL' }] })
  const pkg = buildPackage(manifest, source)
  const trial = runComponentTrial(contacts, pkg, [
    { params: { delay: 0.05, start: 'Go', cycles: 'Hits' }, inputs: { Go: true }, steps: 3, expect: { 'tags.Hits': 1, 'tags.Busy': true } },
    { inputs: { Go: true }, expect: { 'tags.Busy': false, 'tags.Hits': 1 } },
    { params: { enabled: false }, inputs: { Go: false } },
    { inputs: { Go: true }, expect: { 'tags.Busy': false, 'tags.Hits': 2 } },
  ])
  expect(trial.failures).toEqual([])
})

it('rebinds evicted templates without mixing instructions or accepting bytecode from SDK parts', () => {
  const first = instantiatePartScript(source).def!
  const params = resolvePartParams(first.params, {})
  const bind = (def: typeof first) => compileComponents(def, params, tag => tag)
  const expected = bind(first)
  expect(expected).toBeDefined()
  const changed = source.replace('next count = fire ? count + 1', 'next count = fire ? count + 7')
  for (let i = 0; i < 65; i++) {
    const def = instantiatePartScript(changed).def!
    expect(bind(def)).not.toEqual(expected)
  }
  expect(bind(first)).toEqual(expected)
  const copied = { ...first, program: expected![0], bindings: [] }
  expect(bind(copied)).toBeUndefined()
})

function sceneFor(script: string): SceneJSON {
  return { version: SCENE_VERSION, packages: [buildPackage(manifest, script)], parts: [
    { id: 'p', type: 'part', packageId: manifest.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
}

it('executes the same instructions in the indexed device plan and the reference path', () => {
  const scene = sceneFor(source)
  const world = new SimWorld(contacts, scene, { hz: 60 })
  const ref = new SimWorld(contacts, scene, { hz: 60, signalMode: 'reference' })
  try {
    for (let i = 0; i < 20; i++) {
      for (const w of [world, ref]) {
        w.setBehaviorDrivenTags(['Start'])
        w.setBehaviorInputTags({ Start: i !== 9 })
        w.step()
      }
      expect(world.behaviorTagWrites()).toEqual({ Cycles: i < 10 ? 1 : 2, Busy: i % 10 < 6 })
      expect(ref.behaviorTagWrites()).toEqual(world.behaviorTagWrites())
    }
    expect(world['bus'].plan.devices.count).toBe(1)
    expect(world['parts']['callCount']).toBe(0)
  } finally { world.dispose(); ref.dispose() }
})

it('matches motion trigonometry and finite square roots in indexed and reference scans', () => {
  const scene = sceneFor(`oip Rotation {
    input value: real = "Value";
    output root: real = "Root";
    output sine: real = "Sine";
    output cosine: real = "Cosine";
    write root = sqrt(value);
    write sine = sin(value);
    write cosine = cos(value);
  }`)
  const world = new SimWorld(contacts, scene)
  const ref = new SimWorld(contacts, scene, { signalMode: 'reference' })
  try {
    for (const w of [world, ref]) w.setBehaviorDrivenTags(['Value'])
    for (const value of [-4, 0, 0.25, Math.PI / 2, 1e300]) {
      const expected = { Root: Math.sqrt(Math.max(0, value)), Sine: motionTrig.sin(value), Cosine: motionTrig.cos(value) }
      for (const w of [world, ref]) {
        w.setBehaviorInputTags({ Value: value })
        w.step()
        expect(w.behaviorTagWrites()).toEqual(expected)
      }
    }
    expect(world['bus'].plan.instruction(0)).toBeLessThan(0)
    world.step()
    expect(world['parts']['callCount']).toBe(0)
  } finally { world.dispose(); ref.dispose() }
})

it.each([60, 120])('ramps a bounded velocity in real seconds at %d Hz without a JS part callback', hz => {
  const scene = sceneFor(`oip Drive {
    input request: real = "Request";
    output velocity: real = "Velocity";
    output magnitude: real = "Magnitude";
    state speed: number = 0;
    next speed = approach(speed, clamp(request, -1, 1), max(0, min(2, 3)) * dt());
    write velocity = speed;
    write magnitude = abs(speed);
  }`)
  const world = new SimWorld(contacts, scene, { hz })
  const ref = new SimWorld(contacts, scene, { hz, signalMode: 'reference' })
  try {
    for (const w of [world, ref]) w.setBehaviorDrivenTags(['Request'])
    for (let i = 1; i <= hz * 2; i++) {
      for (const w of [world, ref]) {
        w.setBehaviorInputTags({ Request: i <= hz ? 5 : -0.25 })
        w.step()
      }
      const expected = i <= hz ? Math.min(1, 2 * i / hz) : Math.max(-0.25, 1 - 2 * (i - hz) / hz)
      const outputs = world.behaviorTagWrites()
      expect(outputs.Velocity).toBeCloseTo(expected)
      expect(outputs.Magnitude).toBeCloseTo(Math.abs(expected))
      expect(ref.behaviorTagWrites()).toEqual(outputs)
    }
    expect(world['parts']['callCount']).toBe(0)
  } finally { world.dispose(); ref.dispose() }
})

it('preserves a live timer, edge and reordered modes through an edit, direct restore and input replay', () => {
  const run = new SimulationEngine(contacts, sceneFor(source), { hz: 60, recordInputs: true })
  try {
    run.input({ type: 'setDrivenTags', tags: ['Start'] })
    run.input({ type: 'setTags', tags: { Start: true } })
    for (let i = 0; i < 4; i++) run.step()
    const group = run.world['partGroups'].get('p')
    const edited = source.replace('count: number = 0', 'count: number = 500')
      .replace('machine idle {', 'machine extra { extra -> idle when true;')
      .replace('cycles = count;', 'cycles = -count;')
    const { id, behavior, sdk } = buildPackage(manifest, edited)
    run.input({ type: 'reloadPackage', pkg: { id, behavior, sdk } })
    run.step()
    expect(run.world['partGroups'].get('p')).toBe(group)
    expect(run.world.behaviorTagWrites()).toEqual({ Busy: true, Cycles: -1 })
    const point = run.nativeCheckpoint(reason => { throw Error(JSON.stringify(reason)) })!
    const copies: SimulationEngine[] = []
    try {
      copies.push(point.restore())
      copies.push(resumeCheckpoint(contacts, run.checkpoint()))
      for (let i = 5; i < 30; i++) {
        for (const r of [run, ...copies]) {
          if (i === 9 || i === 10) r.input({ type: 'setTags', tags: { Start: i === 10 } })
          r.step()
        }
        expect(run.world.behaviorTagWrites()).toEqual({ Busy: i < 6 || (i >= 10 && i < 16), Cycles: i < 10 ? -1 : -2 })
        for (const r of copies) {
          expect(r.world.stateHash()).toBe(run.world.stateHash())
          expect(r.world.componentState()).toBe(run.world.componentState())
          expect(r.world.behaviorTagWrites()).toEqual(run.world.behaviorTagWrites())
        }
      }
    } finally { for (const copy of copies) copy.dispose(); point.dispose() }
  } finally { run.dispose() }
})

it('restores nested state by field and index when record members move or change type', () => {
  const before = `oip Filter {
    record Sample { point: vec3, valid: bool }
    input x: real = "X";
    output sum: real = "Sum";
    state history: [Sample; 2] = [Sample(vec3(0,0,0), false), Sample(vec3(0,0,0), false)];
    next history = [Sample(vec3(x,0,0),true), history[0]];
    write sum = history[0].point.x + history[1].point.x;
  }`
  // The new fields and the changed type take their initial values. Read both
  // old samples in the first scan after editing.
  const after = `oip Filter {
    record Sample { valid: number, extra: bool, point: vec3 }
    input x: real = "X";
    output sum: real = "Sum";
    state history: [Sample; 2] = [Sample(10,true,vec3(0,0,0)), Sample(20,false,vec3(0,0,0))];
    fn advance(s: [Sample; 2], v: number) -> [Sample; 2] {
      for i in 0..len(s) {
        s[i].point.x = s[i].point.x + v;
      }
      return s;
    }
    next history = advance(history, x);
    write sum = (history[0].extra ? history[0].valid : 0) + history[1].valid
      + history[0].point.x * 2 + history[1].point.x;
  }`
  const run = new SimulationEngine(contacts, sceneFor(before), { recordInputs: true })
  const copies: SimulationEngine[] = []
  try {
    run.input({ type: 'setDrivenTags', tags: ['X'] })
    for (const x of [3, 7]) {
      run.input({ type: 'setTags', tags: { X: x } })
      run.step()
    }
    expect(run.world.behaviorTagWrites()).toEqual({ Sum: 10 })
    const group = run.world['partGroups'].get('p')
    const { id, behavior, sdk } = buildPackage(manifest, after)
    run.input({ type: 'reloadPackage', pkg: { id, behavior, sdk } })
    run.input({ type: 'setTags', tags: { X: 1 } })
    run.step()
    expect(run.world['partGroups'].get('p')).toBe(group)
    expect(run.world.behaviorTagWrites()).toEqual({ Sum: 50 })
    const point = run.nativeCheckpoint(reason => { throw Error(JSON.stringify(reason)) })!
    try {
      copies.push(point.restore())
      copies.push(resumeCheckpoint(contacts, run.checkpoint()))
      for (let n = 1; n <= 4; n++) {
        for (const r of [run, ...copies]) {
          r.step()
          expect(r.world.behaviorTagWrites()).toEqual({ Sum: 50 + 3 * n })
          expect(r.world.componentState()).toBe(run.world.componentState())
        }
      }
    } finally { point.dispose() }
  } finally {
    for (const r of copies) r.dispose()
    run.dispose()
  }
})

it('keeps the Wasm compiler available after malformed types, recursive calls and empty nested loops', () => {
  const expressions = [
    'state x: ' + '['.repeat(5000),
    'fn f() -> bool { return f(); }',
    'fn f() -> bool { for a in 0..10000 { for b in 0..10000 {} } return true; }',
    'fn f() -> bool { return [false, true][2]; }',
  ]
  for (const [i, declaration] of expressions.entries()) {
    const bad = compilePartScript('oip Bad { ' + declaration + ' passive; }')
    expect(bad.code).toBe(['limit', 'invalid_target', 'limit', 'invalid_value'][i])
    expect(compilePartScript(source + ' // ' + i).error).toBe('')
  }
})
