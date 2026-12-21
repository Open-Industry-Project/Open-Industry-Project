import { expect, it } from 'vitest'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { runComponentTrial } from './componentTrial'
import initContacts from './contactModule'
import { validatePart } from './validatePart'
import { SimWorld } from './world'

const manifest: PackageManifest = {
  id: 'test.sequence', name: 'Sequence',
  geometry: { kind: 'rig', links: [
    { name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0, 0] },
  ], joints: [] },
}
const source = `definePart({
  params: {
    start: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Start' },
    level: { type: 'tag', dir: 'in', stType: 'REAL', default: 'Level' },
    stop: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Stop' },
    cycles: { type: 'tag', dir: 'out', stType: 'DINT', default: 'Cycles' },
    running: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Running' },
    pulse: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Pulse' },
    done: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Done' },
    speed: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Speed' },
    delay: { type: 'number', default: 0.1 },
  },
  components: [{
    kind: 'logic', name: 'cycle',
    state: { count: 0, latched: false },
    edges: {
      start: { on: 'rising', when: ['input', 'start'] },
      stop: { on: 'falling', when: ['input', 'start'] },
    },
    timers: { hold: { seconds: ['param', 'delay'], when: ['in', 'run'] } },
    machine: {
      initial: 'idle',
      states: {
        idle: [{ when: ['and', ['edge', 'start'], ['>', ['input', 'level'], 0]], to: 'run' }],
        run: [{ when: ['input', 'stop'], to: 'idle' }, { when: ['timer', 'hold'], to: 'complete' }],
        complete: [{ when: ['not', ['input', 'start']], to: 'idle' }],
      },
    },
    next: {
      count: ['if', ['edge', 'start'], ['+', ['state', 'count'], 1], ['state', 'count']],
      latched: ['input', 'start'],
    },
    outputs: {
      cycles: ['state', 'count'], running: ['in', 'run'], done: ['in', 'complete'],
      pulse: ['or', ['edge', 'start'], ['edge', 'stop']],
      speed: ['if', ['driven', 'level'], ['*', ['input', 'level'], 2], -1],
    },
  }],
})`

const contacts = await initContacts()
function sceneFor(text: string): SceneJSON {
  return { version: SCENE_VERSION, packages: [buildPackage(manifest, text)], parts: [
    { id: 'p', type: 'part', packageId: manifest.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
}

it.each([
  ["['input', 'start']", "['input', 'running']", 'BOOL input'],
  ["default: 'Start'", "length: 8, default: 'Start'", 'scalar tag for start'],
  ["default: 'Level'", "default: 'Start'", 'Conflicting types for logic tag Start'],
  ["['input', 'start']", "['input', 'level']", 'boolean'],
  ["['state', 'count']", "['state', 'missing']", 'Unknown logic reference'],
  ["['+', ['state', 'count'], 1]", "['+', ['state', 'count'], true]", 'number'],
  ["['in', 'run']", "['eval', 'anything']", 'Unknown logic reference'],
  ["to: 'run'", "to: 'typo'", 'Unknown machine state'],
  ["seconds: ['param', 'delay']", 'seconds: 0', 'positive seconds'],
  ["done: ['in', 'complete']", 'done: 1', 'boolean'],
  ["['*', ['input', 'level'], 2]", "['*', ['input', 'level']]", 'argument count'],
  ['next:', 'nxt:', 'Unknown logic component field nxt'],
  ['machine: {', 'machine: null && {', 'logic machine object'],
  ['idle: [{', 'idle: [null, {', 'logic transition from idle object'],
  ['edges: {', 'edges: { bad: null,', 'logic edge bad object'],
  ['timers: {', 'timers: { bad: null,', 'logic timer bad object'],
  ['count: 0', 'count: Infinity', 'finite number'],
])('rejects invalid logic in %s', (from, to, diagnostic) => {
  const result = validatePart(manifest, source.replace(from, to))
  expect(result.diagnostics.map(d => d.message).join(' ')).toContain(diagnostic)
})

it('requires at least one output and accepts wide logic tables', () => {
  const empty = source.replace(/outputs: \{[\s\S]*?\n\s+\},/, 'outputs: {},')
  expect(validatePart(manifest, empty).diagnostics.map(d => d.message).join(' ')).toContain('at least one output')
  const wide = source.replace('count: 0', ['count: 0', ...Array.from({ length: 66 }, (_, i) => 's' + i + ': 0')].join(', '))
    .replace('idle: [{', 'idle: [' + "{ when: false, to: 'idle' },".repeat(256) + '{')
  expect(validatePart(manifest, wide).diagnostics).toEqual([])
})

it('steps driven signals, rising and falling pulses, timers and priority transitions in both runners', () => {
  const scene = sceneFor(source)
  const actual = new SimWorld(contacts, scene, { hz: 60 })
  const ref = new SimWorld(contacts, scene, { hz: 60, signalMode: 'reference' })
  let copy: SimWorld | undefined
  try {
    for (const world of [actual, ref]) world.setBehaviorDrivenTags(['Start', 'Level', 'Stop'])
    for (let i = 0; i < 24; i++) {
      if (i === 4) {
        const point = actual.captureContactTrial()!
        try { copy = point.restore() } finally { point.dispose() }
        expect(copy.componentState()).toBe(actual.componentState())
      }
      const start = i < 10 || i >= 12
      for (const w of copy ? [actual, ref, copy] : [actual, ref]) {
        if (i === 20) w.setBehaviorDrivenTags(['Start', 'Stop'])
        w.setBehaviorInputTags({ Start: start, Level: 0.75, Stop: i === 18 })
        w.step()
      }
      expect(actual['bus'].plan.devices.count).toBe(1)
      const tags = actual.behaviorTagWrites()
      expect(tags, 'step ' + i).toEqual({
        Cycles: i < 12 ? 1 : 2, Running: i < 6 || (i >= 12 && i < 18), Done: i >= 6 && i < 10,
        Pulse: i === 0 || i === 10 || i === 12, Speed: i < 20 ? 1.5 : -1,
      })
      expect(ref.behaviorTagWrites()).toEqual(tags)
      if (copy) {
        expect(copy.behaviorTagWrites()).toEqual(tags)
        expect(copy.componentState()).toBe(actual.componentState())
        expect(copy.stateHash()).toBe(actual.stateHash())
      }
    }
    expect(actual['parts']['callCount']).toBe(0)
  } finally { copy?.dispose(); actual.dispose(); ref.dispose() }
})

it('keeps compatible state, elapsed time, edge samples and mode names across a live logic edit', () => {
  const w = new SimWorld(contacts, sceneFor(source), { hz: 60 })
  let copy: SimWorld | undefined
  try {
    w.setBehaviorDrivenTags(['Start', 'Level'])
    w.setBehaviorInputTags({ Start: true, Level: 2 })
    for (let i = 0; i < 4; i++) w.step()
    const group = w['partGroups'].get('p')
    const edited = source.replace('count: 0, latched: false', 'latched: 9, count: 100, added: 2')
      .replace("latched: ['input', 'start'],", '')
      .replace("idle: [{", "extra: [], idle: [{")
      .replace("['*', ['input', 'level'], 2]", "['+', ['state', 'latched'], ['state', 'added']]")
    w.reloadPackage(buildPackage(manifest, edited))
    for (let i = 4; i <= 6; i++) {
      if (i === 5) {
        const point = w.captureContactTrial()!
        try { copy = point.restore() } finally { point.dispose() }
      }
      w.step()
      copy?.step()
      expect(w['partGroups'].get('p')).toBe(group)
      expect(w.behaviorTagWrites()).toEqual({ Cycles: 1, Pulse: false, Running: i < 6, Done: i === 6, Speed: 11 })
      if (copy) {
        expect(copy.componentState()).toBe(w.componentState())
        expect(copy.behaviorTagWrites()).toEqual(w.behaviorTagWrites())
      }
    }
  } finally { copy?.dispose(); w.dispose() }
})

it('commits simultaneous updates once per step, even for an unconditional machine cycle', () => {
  const scene = sceneFor(`definePart({
    params: {
      run: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Run' },
      read: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Read' },
      a: { type: 'tag', dir: 'out', stType: 'REAL', default: 'A' },
      b: { type: 'tag', dir: 'out', stType: 'REAL', default: 'B' },
      ready: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Ready' },
    },
    components: [{
      kind: 'logic', name: 'swap',
      state: { a: 0, b: 1 }, next: { a: ['state', 'b'], b: ['state', 'a'] },
      machine: { initial: 'a', states: { a: [{ when: true, to: 'b' }], b: [{ when: true, to: 'a' }] } },
      outputs: { a: ['state', 'a'], b: ['state', 'b'], ready: ['in', 'b'], read: ['input', 'run'] },
    }],
  })`)
  for (const signalMode of ['indexed', 'reference'] as const) {
    const w = new SimWorld(contacts, scene, { signalMode })
    try {
      w.setBehaviorDrivenTags(['Run'])
      for (const [i, value] of [NaN, Infinity, -1, true].entries()) {
        w.setBehaviorInputTags({ Run: value })
        w.step()
        expect(w.behaviorTagWrites()).toEqual({ A: 1 - i % 2, B: i % 2, Ready: i % 2 === 0, Read: i >= 2 })
      }
    } finally { w.dispose() }
  }
})

it('handles stateless arithmetic and comparisons across mixed scalar outputs', () => {
  const scene = sceneFor(`definePart({
    params: {
      level: { type: 'tag', dir: 'in', stType: 'REAL', default: 'Level' },
      ratio: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Ratio' },
      low: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Low' },
      high: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'High' },
      under: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Under' },
      over: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Over' },
      exact: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Exact' },
      other: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Other' },
      limit: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Limit' },
      double: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Double' },
    },
    components: [{
      kind: 'logic', name: 'compare',
      outputs: {
        ratio: ['/', ['-', 6, 2], ['input', 'level']],
        low: ['<', ['input', 'level'], 2], high: ['>', ['input', 'level'], 2],
        under: ['<=', ['input', 'level'], 2], over: ['>=', ['input', 'level'], 2],
        exact: ['==', ['input', 'level'], 2], other: ['!=', ['input', 'level'], 2],
        limit: ['*', 1e308, 2], double: ['*', ['input', 'level'], 2],
      },
    }],
  })`)
  for (const signalMode of ['indexed', 'reference'] as const) {
    const w = new SimWorld(contacts, scene, { signalMode })
    try {
      w.setBehaviorDrivenTags(['Level'])
      for (const Level of [0, 2, 4]) {
        w.setBehaviorInputTags({ Level })
        w.step()
        expect(w.behaviorTagWrites()).toEqual({
          Ratio: Level ? 4 / Level : 0, Low: Level < 2, High: Level > 2, Under: Level <= 2, Over: Level >= 2,
          Exact: Level === 2, Other: Level !== 2, Limit: 0, Double: Level * 2,
        })
      }
    } finally { w.dispose() }
  }
})

it('checks numeric inputs and output rewiring through the check-part sequence runner', () => {
  const pkg = buildPackage(manifest, source)
  const inputs = { Start: true, Level: 2 }
  const trial = runComponentTrial(contacts, pkg, [
    { inputs, expect: { 'tags.Pulse': true, 'tags.Speed': 4 } },
    { params: { cycles: 'Total' }, inputs, expect: { 'tags.Pulse': false, 'tags.Total': 1 } },
  ])
  expect(trial.failures).toEqual([])
  expect(() => runComponentTrial(contacts, pkg, [{ inputs: { Level: false } }])).toThrow('finite setpoint')
})
