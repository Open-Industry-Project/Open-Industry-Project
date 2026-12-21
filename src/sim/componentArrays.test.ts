import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { compileComponents } from '../core/parts/componentProgram'
import type { LogicExpression, PartDefinition } from '../core/parts/partApi'
import type { PackageManifest } from '../core/parts/partPackage'
import { instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import initContacts from './contactModule'
import { compiledComponents } from './embeddedBehavior'
import { SimulationEngine } from './engine'
import { resumeCheckpoint } from './reproduce'

const contacts = await initContacts()
const dir = 'examples/oip-script/array-io/'
const manifest = JSON.parse(readFileSync(dir + 'manifest.json', 'utf8')) as PackageManifest
const alarm = readFileSync(dir + 'behavior.oips', 'utf8')

function sdk(def: PartDefinition) {
  return 'definePart(' + JSON.stringify(def) + ')'
}

function scene(source: string): SceneJSON {
  return { version: SCENE_VERSION, packages: [buildPackage(manifest, source)], parts: [
    { id: 'a', type: 'part', packageId: manifest.id, position: [0, 1, 0], rotationY: 0, params: {} },
  ] }
}

const eye = ['input', 'eyes', ['index']] as const
const feedback = ['previous', 'lamps', ['index']] as const

function alarmBank(length: number, rule: LogicExpression<string, true> = ['or', eye, feedback], initial = false) {
  return sdk({
    params: {
      eyes: { type: 'tag', dir: 'in', stType: 'BOOL', length, default: 'Eye' },
      reset: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Reset' },
      lamps: { type: 'tag', dir: 'out', stType: 'BOOL', length, default: 'Lamp' },
    },
    components: [{
      kind: 'logic', name: 'AlarmMemory',
      state: { latch: { length, initial } },
      next: { latch: ['each', ['and', ['not', ['input', 'reset']], rule]] },
      outputs: { lamps: ['each', ['state', 'latch', ['index']]] },
    }],
  })
}

function bindLogic(def: PartDefinition, params: Record<string, string | number> = {}) {
  const op = compileComponents(def, resolvePartParams(def.params, params), tag => tag)![0]
  if (op?.kind !== 'logic') throw Error('Expected a logic program')
  return op
}

it('copies cached SDK bindings and rechecks changed declarations on the same definition', () => {
  const def = { ...instantiatePartScript(alarmBank(2048)).def! }
  const bind = () => bindLogic(def)
  const first = bind()
  first.outputs[0]!.tag = 'bad'
  first.registers.length = 0
  const other = bind()
  expect(other.outputs[0]!.tag).toBe('Lamp[0]')
  expect(other.registers.length).toBeGreaterThan(0)
  Object.assign(def, instantiatePartScript(alarmBank(1024)).def!)
  expect(bind().outputs).toHaveLength(1024)
  def.components = []
  expect(bind).toThrow(/nonempty/)
}, 30000)

it('uses the edited SDK instructions and defaults while retaining the same wide ports', () => {
  const before = bindLogic(instantiatePartScript(alarmBank(2048)).def!)
  before.inputs[1]!.tag = 'bad'
  const edited = instantiatePartScript(alarmBank(2048, ['and', eye, feedback], true)).def!
  const after = bindLogic(edited)
  expect(after.code).not.toEqual(before.code)
  expect(before.registers[2047]).toBe(0)
  expect(after.registers[2047]).toBe(1)
  expect(after.inputs[1]!.tag).toBe('Eye[0]')
  expect(after.inputs[2049]).toMatchObject({ tag: 'Lamp[0]', previous: true })
  const invalid = instantiatePartScript(alarmBank(2048, ['+', eye, feedback])).def!
  expect(() => bindLogic(invalid)).toThrow(/Expected a number/)
}, 30000)

it('rebinds reordered SDK reads and validates the resolved feedback tags after edits', () => {
  const before = bindLogic(instantiatePartScript(alarmBank(2048)).def!)
  expect(before.inputs[1]!.tag).toBe('Eye[0]')
  const edited = instantiatePartScript(alarmBank(2048, ['or', feedback, eye])).def!
  const after = bindLogic(edited)
  expect(after.inputs[1]).toMatchObject({ tag: 'Lamp[0]', previous: true })
  expect(after.inputs[2049]!.tag).toBe('Eye[0]')
  const remapped = bindLogic(edited, { lamps: 'Other' })
  expect(remapped.inputs[2048]).toMatchObject({ tag: 'Other[2047]', previous: true })
  expect(remapped.outputs[2047]!.tag).toBe('Other[2047]')
  expect(() => bindLogic(edited, { lamps: '' })).toThrow(/Local feedback/)
}, 30000)

it('updates SDK constants and checks unused scalar aliases against resolved array cells', () => {
  const def: PartDefinition = {
    params: {
      speed: { type: 'number', default: 2.5 },
      speeds: { type: 'tag', dir: 'out', stType: 'REAL', length: 2048, default: 'Speed' },
      spare: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Spare' },
    },
    components: [{ kind: 'logic', name: 'Drive', outputs: { speeds: ['each', ['param', 'speed']] } }],
  }
  const before = bindLogic(def)
  const after = bindLogic(def, { speed: 3.25 })
  expect(before.registers).toContain(2.5)
  expect(after.registers).toContain(3.25)
  expect(after.registers).not.toContain(2.5)
  expect(() => bindLogic(def, { spare: 'Speed[17]' })).toThrow(/Conflicting types/)
  expect(bindLogic(def).outputs[17]!.tag).toBe('Speed[17]')
}, 30000)

it('keeps the same instruction count from one to 10,000 channels and matches OIP Script through the PLC', () => {
  function cycle(part: string, n: number) {
    const run = new SimulationEngine(contacts, scene(part), { hz: 100 })
    try {
      const inputs = Array.from({ length: n }, (_, i) => 'Lamp[' + i + ']')
      const outputs = Array.from({ length: n }, (_, i) => 'Eye[' + i + ']').concat('Reset')
      const source = `VAR_INPUT Lamp : ARRAY[0..${n - 1}] OF BOOL; END_VAR
        VAR_OUTPUT Eye : ARRAY[0..${n - 1}] OF BOOL; Reset : BOOL; END_VAR
        Eye[0] := Lamp[${n - 1}];
        Eye[${n - 1}] := NOT Lamp[${n - 1}];
        Reset := Lamp[0];`
      run.input({ type: 'setDrivenTags', tags: outputs })
      run.input({ type: 'runProgram', runs: [{ controller: null, periodSec: 0.01, source, wired: { inputs, outputs } }] })
      const lit = []
      for (let step = 0; step < 6; step++) {
        run.step(true)
        const tags = run.world.behaviorTagWrites()
        expect(Object.keys(tags)).toHaveLength(n)
        lit.push(inputs.filter(key => tags[key]))
      }
      const bus = run.world['bus']
      expect(bus.plan.devices.count).toBe(1)
      const op = compiledComponents(bus.behaviors[0]!.handle)![0]!
      if (op.kind !== 'logic') throw Error('Expected a logic program')
      return { lit, words: op.code.length }
    } finally { run.dispose() }
  }
  const wide = cycle(alarmBank(10000), 10000)
  expect(wide.words).toBe(cycle(alarmBank(1), 1).words)
  expect(wide.lit).toEqual([[], ['Lamp[9999]'], ['Lamp[0]', 'Lamp[9999]'], [], ['Lamp[9999]'], ['Lamp[0]', 'Lamp[9999]']])
  expect(cycle(alarm, 10000).lit).toEqual(wide.lit)
}, 30000)

function memory(length: number, initial = 5) {
  const at = ['input', 'address'] as const
  return sdk({
    params: {
      address: { type: 'tag', dir: 'in', stType: 'REAL', default: 'Address' },
      sample: { type: 'tag', dir: 'in', stType: 'REAL', length, default: 'Sample' },
      connected: { type: 'tag', dir: 'out', stType: 'BOOL', length, default: 'Connected' },
      pulse: { type: 'tag', dir: 'out', stType: 'REAL', length, default: 'Pulse' },
      value: { type: 'tag', dir: 'out', stType: 'REAL', length, default: 'Value' },
      last: { type: 'tag', dir: 'out', stType: 'REAL', length, default: 'Last' },
      selected: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Selected' },
    },
    components: [{
      kind: 'logic', name: 'Memory',
      state: { cells: { length, initial }, old: { length, initial: 0 } },
      next: {
        cells: ['setAt', at, ['input', 'sample', at]],
        old: ['each', ['state', 'cells', ['index']]],
      },
      outputs: {
        connected: ['each', ['driven', 'sample', ['index']]],
        pulse: ['setAt', at, ['state', 'cells', at]],
        value: ['each', ['state', 'cells', ['index']]],
        last: ['each', ['state', 'old', ['index']]],
        selected: ['state', 'cells', at],
      },
    }],
  })
}

it.each([1, 3])('holds untouched state, clears unwritten outputs and bounds dynamic indices at width %i', n => {
  const run = new SimulationEngine(contacts, scene(memory(n)))
  try {
    const slot = n - 1
    const key = 'Sample[' + slot + ']'
    run.input({ type: 'setDrivenTags', tags: ['Address', key] })
    const cells = new Array<number>(n).fill(5)
    for (const address of [slot, -1, 0.5, n, 0]) {
      run.input({ type: 'setTags', tags: { Address: address, [key]: -2.5 } })
      run.step()
      const tags = run.world.behaviorTagWrites()
      const prior = cells.slice()
      if (Number.isInteger(address) && address >= 0 && address < n) cells[address] = address === slot ? -2.5 : 0
      expect(tags.Selected).toBe(address === slot ? -2.5 : 0)
      for (let i = 0; i < n; i++) {
        const suffix = '[' + i + ']'
        expect(tags['Connected' + suffix]).toBe(i === slot)
        expect(tags['Pulse' + suffix]).toBe(address === slot && i === slot ? -2.5 : 0)
        expect(tags['Value' + suffix]).toBe(cells[i])
        expect(tags['Last' + suffix]).toBe(prior[i])
      }
    }
  } finally { run.dispose() }
})

it.each([1, 128])('keeps signed zero through a sleeping feedback loop at width %i', n => {
  const run = new SimulationEngine(contacts, scene(`oip Feedback {
    input sample: [real; ${n}] = "Sample";
    output current: [real; ${n}] = "Current";
    output delayed: [real; ${n}] = "Delayed";
    for i in 0..${n} {
      write current[i] = sample[i];
      write delayed[i] = previous(current)[i];
    }
  }`))
  try {
    const index = '[' + (n - 1) + ']'
    const key = 'Sample' + index
    run.input({ type: 'setDrivenTags', tags: [key] })
    for (const value of [0, -0, 0]) {
      run.input({ type: 'setTags', tags: { [key]: value } })
      run.step()
      expect(run.world.behaviorTagWrites()['Current' + index]).toBe(value)
      run.step()
      expect(run.world.behaviorTagWrites()['Delayed' + index]).toBe(value)
      run.step()
    }
  } finally { run.dispose() }
})

it('preserves independently wired array state across a live edit and checkpoint replay', () => {
  const project = scene(memory(3))
  project.parts.push({ id: 'b', type: 'part', packageId: manifest.id, position: [2, 1, 0], rotationY: 0,
    params: { sample: 'Other', value: 'OtherValue' } })
  const run = new SimulationEngine(contacts, project, { recordInputs: true })
  let copy: SimulationEngine | undefined
  try {
    run.input({ type: 'setDrivenTags', tags: ['Address', 'Sample[1]', 'Other[1]'] })
    run.input({ type: 'setTags', tags: { Address: 1, 'Sample[1]': 8, 'Other[1]': 13 } })
    run.step()
    const { id, behavior, sdk } = buildPackage(manifest, memory(3, 99))
    run.input({ type: 'reloadPackage', pkg: { id, behavior, sdk } })
    run.input({ type: 'setTags', tags: { Address: -1 } })
    run.step()
    copy = resumeCheckpoint(contacts, run.checkpoint())
    for (const engine of [run, copy]) {
      engine.input({ type: 'setTags', tags: { Address: 0 } })
      engine.step()
      expect(engine.world.behaviorTagWrites()).toMatchObject({
        'Value[0]': 0, 'Value[1]': 8, 'Value[2]': 5, 'OtherValue[1]': 13, 'OtherValue[2]': 5,
      })
    }
    expect(copy.world.componentState()).toBe(run.world.componentState())
  } finally { copy?.dispose(); run.dispose() }
})
