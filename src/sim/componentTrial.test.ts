import { shippedBehavior } from './shippedParts.node'
import { readdirSync, readFileSync } from 'node:fs'
import initContacts from './contactModule'
import { expect, it } from 'vitest'
import { withProjectPackages } from '../core/parts/partRegistry'
import { sequencePackages } from '../core/parts/sequencePackages'
import { buildPackage } from './buildPackage'
import { checkComponentSequence, compileComponentSequence, runComponentTrial } from './componentTrial'
import { webComponentSequence } from './webProject'

function shippedPart(name: string) {
  return buildPackage(JSON.parse(readFileSync('examples/parts/' + name + '/rig.json', 'utf8')), shippedBehavior(name))
}

const blade = shippedPart('blade-stop')
const contacts = await initContacts()

it('samples hand-authored links on a passive rig at placement and after resizing', async () => {
  const pkg = shippedPart('fence')
  const sequence = [
    { expect: { 'links.barrier.copies': 1, 'links.barrier.size.x': 4 } },
    { params: { length: 3, height: 1.6 }, expect: { 'links.barrier.size.x': 3, 'links.barrier.offset.y': 0.8 } },
  ]
  const resized = await checkComponentSequence(pkg, sequence.slice(1), 'checks-only')
  expect(resized).toMatchObject({ backend: 'linked', checks: 2, failures: [] })
  const result = await checkComponentSequence(pkg, sequence, 'checks-only')
  expect(result).toMatchObject({ checks: 4, failures: [] })
  expect(result.samples.map(s => s.actual)).toEqual(sequence.map(s => s.expect))
  expect(runComponentTrial(contacts, pkg, sequence, 'checks-only')).toEqual({ ...result, backend: 'general' })
  const mismatch = await checkComponentSequence(pkg, [{ expect: { 'links.barrier.copies': 2 } }])
  expect(mismatch.failures).toEqual(['Step 1 links.barrier.copies expected 2, got 1'])
})

it('rejects empty observations and points named controller checks to project tests', async () => {
  await expect(checkComponentSequence(shippedPart('box'), [{}])).rejects.toThrow('No components or rig links')
  const button = shippedPart('push-button')
  await expect(checkComponentSequence(button, [{}])).rejects.toThrow(/controller button.*run_test.*test-project/)
  expect(() => runComponentTrial(contacts, button, [{}])).toThrow(/controller button/)
})

it('includes products selected at later checkpoints and their dependencies in the Rust request', () => {
  const manifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
  const pkg = buildPackage(manifest, `oip Fixture {
    param cargo: string = "oip.box" { product: true };
    passive;
  }`)
  const sequence = [{}, { params: { cargo: 'oip.unit-load' } }]
  const packages = ['box', 'pallet', 'unit-load', 'fence'].map(shippedPart)
  const deps = withProjectPackages({ packages }, () => sequencePackages(pkg, sequence))
  expect(deps.map(p => p.id).sort()).toEqual(['oip.box', 'oip.pallet', 'oip.unit-load'])
  const { request } = compileComponentSequence(pkg, sequence, 'summary', deps)
  expect(request!.project.packages?.map(p => p.id).sort()).toEqual([pkg.id, 'oip.box', 'oip.pallet', 'oip.unit-load'])
})

it('steps a single part, rebinds an edited input and reports mismatches at the right step', () => {
  const result = runComponentTrial(contacts, blade, [
    { params: { tag: 'Up' }, inputs: { Up: false }, expect: { 'joints.raise': 0 } },
    { steps: 3, inputs: { Up: true }, expect: { 'joints.raise': 0.03 } },
    { params: { tag: 'Next' }, inputs: { Next: true }, expect: { 'joints.raise': 0.04 } },
    { steps: 10, inputs: { Next: false }, expect: { 'values.active': true } },
  ])
  expect(result.samples[2]!.components[0]).toMatchObject({ state: 'motion', primary: 'Next' })
  expect(result.failures).toEqual(['Step 15 values.active expected true, got false'])
})

it('rejects unknown commands and malformed checkpoints', () => {
  expect(() => runComponentTrial(contacts, blade, [{ inputs: { Typo: true } }])).toThrow('Unknown input Typo')
  expect(() => runComponentTrial(contacts, blade, [{ params: { tag: 'Up' }, inputs: { Up: 2 } }])).toThrow('Expected a boolean')
  expect(() => runComponentTrial(contacts, blade, [{ steps: 1.5 }])).toThrow('positive integer')
  expect(() => runComponentTrial(contacts, blade, [{ expects: {} }])).toThrow('Unknown checkpoint field')
  expect(() => runComponentTrial(contacts, blade, [{ expect: null }])).toThrow('Expected an object for expect')
  expect(() => runComponentTrial(contacts, blade, [
    { params: { tag: 'Start' } }, { params: { tag: 'Next' }, inputs: { Start: true } },
  ])).toThrow('Checkpoint 2: Unknown input Start')
})

it('rejects impossible trial sizes before stepping or expanding checkpoints', () => {
  const last = Number.MAX_SAFE_INTEGER
  expect(() => compileComponentSequence(blade, [{ steps: last - 1 }, {}])).not.toThrow()
  expect(() => compileComponentSequence(blade, [{ steps: last }, {}])).toThrow('Checkpoint 2: Total steps exceed')
  const oversized = new Array(Math.floor(64 * 1024 * 1024 / 260) + 1)
  expect(() => compileComponentSequence(blade, oversized, 'summary')).toThrow(/64 MiB/)
})

it('checks the resolved command image at the Rust boundary after each rewire', async () => {
  const { pkg } = example('speed-ramp')
  const { project } = compileComponentSequence(pkg, [{}]).request!
  await expect(webComponentSequence(project, [
    { steps: 1, inputs: { RequestedSpeed: true } },
  ])).rejects.toThrow('Expected a finite setpoint for RequestedSpeed')
  await expect(webComponentSequence(project, [
    { steps: 1, inputs: { RequestedSpeed: 0.2 } },
    { steps: 1, params: { request: 'Next' }, inputs: { RequestedSpeed: 0.1 } },
  ])).rejects.toThrow('Checkpoint 2: Unknown input RequestedSpeed')
})

it('drives a dense bus and retains only the requested readings across a tag edit', async () => {
  const { pkg } = example('array-io')
  const inputs = Object.fromEntries(Array.from({ length: 10000 }, (_, i) => ['Eye[' + i + ']', i % 2 === 1]))
  const first = { 'tags.Lamp[0]': false, 'tags.Lamp[9999]': true }
  const second = { 'tags.Lamp[10]': true, 'tags.Lamp[9999]': true }
  const result = runComponentTrial(contacts, pkg, [
    { inputs, expect: first },
    { params: { eyes: 'Next' }, inputs: { 'Next[10]': true }, expect: second },
  ], 'checks-only')
  expect(result.failures).toEqual([])
  expect(result.checks).toBe(4)
  expect(result.samples).toEqual([
    { step: 1, components: [], actual: first },
    { step: 2, components: [], actual: second },
  ])
  const linked = await checkComponentSequence(pkg, [
    { inputs, expect: first },
    { params: { eyes: 'Next' }, inputs: { 'Next[10]': true }, expect: second },
  ], 'checks-only')
  expect(linked).toEqual({ ...result, backend: 'linked' })
}, 30_000)

function example(name: string) {
  const dir = 'examples/oip-script/' + name + '/'
  const manifest = JSON.parse(readFileSync(dir + 'manifest.json', 'utf8'))
  const pkg = buildPackage(manifest, readFileSync(dir + 'behavior.oips', 'utf8'))
  const sequence = JSON.parse(readFileSync(dir + 'sequence.json', 'utf8')) as { params?: unknown }[]
  return { pkg, sequence }
}

it('budgets repeated input port tables before running a trial with one small output', async () => {
  const pkg = buildPackage(JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8')), `oip Bank {
    input eyes: [bool; 10000] = "Eye";
    output first: bool = "First";
    write first = eyes[0];
  }`)
  const sequence = Array.from({ length: 100 }, (_, i) => ({
    inputs: { 'Eye[0]': i % 2 === 0 }, expect: { 'tags.First': i % 2 === 0 },
  }))
  expect(() => compileComponentSequence(pkg, sequence)).toThrow(/64 MiB.*--checks-only/)
  const compact = await checkComponentSequence(pkg, sequence, 'checks-only')
  expect(compact).toMatchObject({ backend: 'linked', checks: 100, failures: [] })
  expect(compact.samples.at(-1)).toEqual({ step: 100, components: [], actual: { 'tags.First': false } })
}, 30_000)

const examples = readdirSync('examples/oip-script', { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()

it.each(examples)('matches every scene-host reading through parameter edits in %s', async name => {
  const { pkg, sequence } = example(name)
  const expected = runComponentTrial(contacts, pkg, sequence)
  expect(expected.failures).toEqual([])
  const actual = await checkComponentSequence(pkg, sequence)
  expect(actual.backend).toBe('linked')
  expect(actual.failures).toEqual([])
  expect(actual.steps).toBe(expected.steps)
  expect(actual.samples.map(s => s.actual)).toEqual(expected.samples.map(s => s.actual))
  const checked = await checkComponentSequence(pkg, sequence, 'checks-only')
  expect(checked.backend).toBe('linked')
  expect(checked.failures).toEqual([])
  expect(checked.checks).toBe(expected.checks)
}, 30_000)

it('applies initial array bindings and holds the last output after release across Rust batches', async () => {
  const { pkg } = example('array-io')
  const sequence = [
    { params: { eyes: 'Photo', lamps: 'Saved' }, inputs: { 'Photo[9999]': true }, steps: 111,
      expect: { 'tags.Saved[0]': false, 'tags.Saved[9999]': true } },
    { params: { eyes: 'Photo' }, inputs: { 'Photo[9999]': false }, steps: 8, expect: { 'tags.Saved[9999]': true } },
    { steps: 120, expect: { 'tags.Saved[9999]': true } },
    { inputs: { Reset: true }, expect: { 'tags.Saved[9999]': false } },
  ]
  const checked = await checkComponentSequence(pkg, sequence, 'checks-only')
  expect(checked).toEqual({ ...runComponentTrial(contacts, pkg, sequence, 'checks-only'), backend: 'linked' })
  expect(checked).toMatchObject({ checks: 5, steps: 240, failures: [] })
  expect(checked.samples.map(s => s.actual)).toEqual(sequence.map(s => s.expect))
  const summary = await checkComponentSequence(pkg, sequence, 'summary')
  expect(summary).toEqual({ ...checked, samples: [] })
}, 30_000)

it('distinguishes a false command from a released pin and reports the original failing step', async () => {
  const pkg = buildPackage(JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8')), `oip Test {
    input command: bool = "Command";
    output bound: bool = "Bound";
    write bound = driven(command);
  }`)
  const checks = [
    { inputs: { Command: false }, steps: 3, expect: { 'tags.Bound': true } },
    { steps: 10, expect: { 'tags.Bound': true } },
  ]
  const result = await checkComponentSequence(pkg, checks, 'summary')
  expect(result).toMatchObject({ backend: 'linked', checks: 2, steps: 13, failures: ['Step 13 tags.Bound expected true, got false'] })
  const missing = [{ inputs: { Command: false }, expect: { 'tags.Command': false } }]
  const compact = await checkComponentSequence(pkg, missing, 'checks-only')
  expect(compact.failures).toEqual(['Step 1 tags.Command expected false, got undefined'])
  expect(compact.failures).toEqual((await checkComponentSequence(pkg, missing)).failures)
  await expect(checkComponentSequence(pkg, [{ inputs: { Command: 1 } }])).rejects.toThrow('Expected a boolean for Command')
  await expect(checkComponentSequence(pkg, [{}, { inputs: { Cmd: true } }])).rejects.toThrow('Checkpoint 2: Unknown input Cmd')
})

it('keeps JavaScript components on the script host even for a fixed placement', async () => {
  const pkg = buildPackage(JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8')), `definePart({
    params: { led: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'LED' } },
    components: [{ kind: 'logic', name: 'indicator', outputs: { led: true } }]
  })`)
  const result = await checkComponentSequence(pkg, [{ steps: 4, expect: { 'tags.LED': true } }], 'checks-only')
  expect(result).toMatchObject({ backend: 'general', checks: 1, failures: [] })
})
