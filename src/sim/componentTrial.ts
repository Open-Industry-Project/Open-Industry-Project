import { canonicalAddress } from '../core/io/iecAddress'
import { rigSurface } from '../core/geometry/rigSurface'
import { componentPorts, sameInstruction } from '../core/parts/componentDefinition'
import { compileComponents } from '../core/parts/componentProgram'
import { oipController, passiveOipPart } from '../core/parts/oipCompiler'
import { partDiagnosticsFor } from '../core/parts/partDiagnostics'
import { isOipScript } from '../core/parts/oipSource'
import type { PartPackage } from '../core/parts/partPackage'
import { withParamArgs } from '../core/parts/partParamArgs'
import { listPackages, withProjectPackages } from '../core/parts/partRegistry'
import { instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import { sequencePackages } from '../core/parts/sequencePackages'
import { arrayInstanceDeltas, resolvedBoxSize, resolvedCylinder, resolvedOffset, type RigParams } from '../core/rig/rigPose'
import { PROJECT_VERSION, type ProjectJSON } from '../core/project/project'
import { SCENE_VERSION, type SceneJSON, type SdkPart } from '../core/types'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'
import type { ContactModule } from './worldTypes'

function fields(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an object for ' + label)
  for (const key of Object.keys(value)) if (key in Object.prototype) throw Error('Invalid key ' + key)
  return value as Record<string, unknown>
}

// Report the same local dimensions the rig resolves for the renderer and the collider.
function linkDimensions(pkg: PartPackage, params: RigParams, passive: boolean) {
  const values: Record<string, number> = {}
  if (pkg.geometry.kind !== 'rig' || (!passive && !pkg.scriptLinks)) return values
  const generated = passive ? undefined : new Set(pkg.scriptLinks)
  for (const link of pkg.geometry.links) {
    if (generated && !generated.has(link.name)) continue
    const prefix = 'links.' + link.name + '.'
    const vector = (name: string, v: number[]) => v.forEach((n, i) => { values[prefix + name + '.' + 'xyz'[i]] = n })
    const { shape, array } = link
    vector('offset', resolvedOffset(link.offset, link.offsetParams, params))
    values[prefix + 'copies'] = array ? arrayInstanceDeltas(array, params).length : 1
    if (array?.step) vector('step', resolvedOffset(array.step, array.stepParams, params))
    if (shape.kind === 'box') vector('size', resolvedBoxSize(shape.size, shape.sizeParams, params))
    if (shape.kind === 'surface') {
      const { min, max, desc } = rigSurface(shape, params)
      vector('size', max.map((n, i) => n - min[i]!))
      values[prefix + 'triangles'] = desc.indices.length / 3
    }
    if (shape.kind === 'cylinder') {
      const { radius, height } = resolvedCylinder(shape, params)
      values[prefix + 'radius'] = radius
      values[prefix + 'height'] = height
    }
  }
  return values
}

// A bus may have thousands of cells. Index the first declaration of each
// input once per binding, including after a checkpoint edits its tag base.
function inputTypes(components: ReturnType<typeof componentPorts>[]) {
  const types = new Map<string, 'boolean' | 'number'>()
  const add = (key: string | undefined, numeric: boolean) => {
    if (key && !types.has(key)) types.set(key, numeric ? 'number' : 'boolean')
  }
  for (const c of components) {
    if (c.inputs) {
      for (const p of c.inputs) if (!p.previous) add(p.tag, p.type !== 'BOOL')
    } else {
      add(c.secondary, c.kind !== 'curtain')
      add(c.primary, c.kind === 'lampBank')
    }
  }
  return types
}

// A few checks at the ends of a wide bus need neither a frame nor a complete tag snapshot.
function readings(w: SimulationEngine['world'], { names }: Checkpoints[number]) {
  const actual: Reading = {}
  const frame = !names || names.some(n => /^(joints|lamps|values)\./.test(n)) ? w.frame() : undefined
  const needTags = !names || names.some(name => name.startsWith('tags.'))
  const image = names && needTags ? w.behaviorSignals() : undefined
  const tags = needTags && !image ? w.behaviorTagWrites() : undefined
  const groups = { tags, joints: frame?.joints?.trial, lamps: frame?.lamps?.trial, values: frame?.values?.trial }
  if (!names) {
    for (const [group, values] of Object.entries(groups)) {
      for (const [key, value] of Object.entries(values ?? {})) actual[group + '.' + key] = value
    }
    return actual
  }
  for (const name of names) {
    const dot = name.indexOf('.')
    if (dot < 1) continue
    const group = name.slice(0, dot)
    const key = name.slice(dot + 1)
    if (image && group === 'tags') {
      const value = image.read(image.slot(key))
      if (value !== undefined) actual[name] = value
    } else if (Object.hasOwn(groups, group)) {
      const table = groups[group as keyof typeof groups]
      if (table && Object.hasOwn(table, key)) actual[name] = table[key]!
    }
  }
  return actual
}

type Report = 'full' | 'checks-only' | 'summary'

const encoding = new TextEncoder()
const REPORT_LIMIT = 64 * 1024 * 1024

// CLI JSON nests each field under reports[i].test.samples[j]. Count the
// indentation on continuation lines without serializing the entire report.
function fieldBytes(value: object | string): number {
  const text = JSON.stringify(value, null, 2)
  let bytes = encoding.encode(text).byteLength
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) bytes += 10
  return bytes
}

function checkSize(bytes: number, report: Report) {
  if (bytes > REPORT_LIMIT) {
    const hint = report === 'full' ? 'Use --checks-only or fewer checkpoints.' : 'Select fewer fields or checkpoints.'
    throw Error('Part trial report exceeds 64 MiB. ' + hint)
  }
  return bytes
}

// Validate once before opening a world. Resolve the command types again only
// when a checkpoint edits the placement.
function prepare(pkg: PartPackage, sequence: unknown, report: Report) {
  if (!Array.isArray(sequence) || !sequence.length) throw Error('Expected a nonempty array of checkpoints')
  // Even a summary reads a sample per interval. Rust charges 256 bytes
  // plus two bytes per encoded byte, including the empty object's braces.
  const sampleBytes = checkSize((256 + 2 * 2) * sequence.length, report)
  const compact = report !== 'full'
  const { def, error } = instantiatePartScript(pkg.behavior)
  if (!def) throw Error(error)
  const passive = passiveOipPart(def)
  const controller = oipController(def)
  const checkpoints = []
  let components: ReturnType<typeof componentPorts>[] | undefined
  let types = new Map<string, 'boolean' | 'number'>()
  let dimensions: Record<string, number> = {}
  let bindingBytes = 0, totalSteps = 0
  let reserved = checkSize(1024 + (report === 'summary' ? 0 : sampleBytes), report)
  let part: SdkPart = { id: 'trial', type: 'part', packageId: pkg.id, params: {}, position: [0, 1, 0], rotationY: 0 }
  for (const [i, entry] of sequence.entries()) {
    const test = fields(entry, 'checkpoint ' + (i + 1))
    for (const name of Object.keys(test)) {
      if (!['params', 'inputs', 'steps', 'expect'].includes(name)) throw Error('Unknown checkpoint field ' + name)
    }
    const steps = test.steps === undefined ? 1 : test.steps
    if (typeof steps !== 'number' || !Number.isSafeInteger(steps) || steps < 1) throw Error('Expected positive integer steps')
    totalSteps += steps
    if (!Number.isSafeInteger(totalSteps)) throw Error(`Checkpoint ${i + 1}: Total steps exceed the simulation clock range`)
    const expected = fields(test.expect === undefined ? {} : test.expect, 'expect')
    if (test.params !== undefined) {
      const next = withParamArgs(part, fields(test.params, 'params'))
      if (!sameInstruction(part.params, next.params)) {
        part = next
        components = undefined
      }
    }
    if (!components) {
      const params = resolvePartParams(def.params, part.params)
      const ops = compileComponents(def, params, name => canonicalAddress(name) ?? name)
      if (controller || (!ops && !passive)) {
        const kind = controller ? 'OIP Script controller ' + controller.kind : 'JavaScript callbacks'
        throw Error('Component checkpoints cannot run ' + kind + '. Place the part and use run_test or npm run test-project.')
      }
      components = (ops ?? []).map(componentPorts)
      types = inputTypes(components)
      dimensions = linkDimensions(pkg, params as RigParams, passive)
      if (!components.length && !Object.keys(dimensions).length) {
        throw Error('No components or rig links to sample. Omit the sequence to validate the part or use a project test.')
      }
      // The port table is shared in memory but appears in every full sample.
      if (!compact) bindingBytes = fieldBytes(components) + fieldBytes(dimensions)
    }
    const inputs: Record<string, number | boolean> = {}
    for (const [name, value] of Object.entries(fields(test.inputs === undefined ? {} : test.inputs, 'inputs'))) {
      const key = canonicalAddress(name) ?? name
      const type = types.get(key)
      if (!type) throw Error(`Checkpoint ${i + 1}: Unknown input ${name}`)
      if (type === 'number') {
        if (typeof value !== 'number' || !Number.isFinite(value)) throw Error(`Checkpoint ${i + 1}: Expected a finite setpoint for ${name}`)
      } else if (typeof value !== 'boolean') throw Error(`Checkpoint ${i + 1}: Expected a boolean for ${name}`)
      inputs[key] = value
    }
    const names = compact ? Object.keys(expected) : undefined
    if (!compact) reserved = checkSize(reserved + bindingBytes, report)
    checkpoints.push({ part, inputs, steps, expected, names, reserved,
      components: compact ? [] : components, dimensions })
  }
  return checkpoints
}

type Checkpoints = ReturnType<typeof prepare>
type Reading = Record<string, string | boolean | number>

function evaluate(checkpoints: Checkpoints, report: Report, backend: 'linked' | 'general', hz: number,
  read: (checkpoint: Checkpoints[number], index: number) => Reading) {
  const samples = []
  const failures: string[] = []
  let checks = 0, omitted = 0, step = 0
  let bytes = checkpoints.at(-1)!.reserved
  for (const [i, checkpoint] of checkpoints.entries()) {
    const { steps, expected, components, dimensions, names } = checkpoint
    step += steps
    const actual = read(checkpoint, i)
    if (report === 'full') bytes = checkSize(bytes + fieldBytes(actual), report)
    for (const name of names ?? Object.keys(dimensions)) {
      if (Object.hasOwn(dimensions, name)) actual[name] = dimensions[name]!
    }
    if (report === 'checks-only') bytes = checkSize(bytes + fieldBytes(actual), report)
    if (report !== 'summary') samples.push({ step, components, actual })
    for (const [name, value] of Object.entries(expected)) {
      checks++
      const result = actual[name]
      if (result === value || (typeof value === 'number' && typeof result === 'number' && Math.abs(result - value) <= 1e-6)) continue
      if (report !== 'full' && failures.length >= 20) omitted++
      else {
        const message = `Step ${step} ${name} expected ${JSON.stringify(value)}, got ${String(result)}`
        // The CLI also lists each failed assertion under problems.
        bytes = checkSize(bytes + 128 + 2 * fieldBytes(message), report)
        failures.push(message)
      }
    }
  }
  return { backend, hz, checkpoints: checkpoints.length, steps: step, samples, failures, checks, omitted }
}

function scene(pkg: PartPackage, part: SdkPart): SceneJSON {
  return { version: SCENE_VERSION, packages: [pkg], parts: [part] }
}

function general(contacts: ContactModule, pkg: PartPackage, checkpoints: Checkpoints, report: Report) {
  let current = checkpoints[0]!.part
  const run = new SimulationEngine(contacts, scene(pkg, current))
  try {
    return evaluate(checkpoints, report, 'general', run.world.hz, checkpoint => {
      const { part, inputs, steps } = checkpoint
      if (part !== current) run.world.updateScene(scene(pkg, part))
      current = part
      run.world.setBehaviorDrivenTags(Object.keys(inputs))
      run.world.setBehaviorInputTags(inputs)
      for (let j = 0; j < steps; j++) run.step()
      const faults = partDiagnosticsFor(part.id)
      if (faults.length) throw Error(faults.map(d => d.message).join('\n'))
      return readings(run.world, checkpoint)
    })
  } finally {
    run.dispose()
  }
}

/** Synchronous part checks using the scene-edit host. */
export function runComponentTrial(contacts: ContactModule, pkg: PartPackage, sequence: unknown, report: Report = 'full') {
  return withProjectPackages({ packages: [...listPackages(), pkg] }, () =>
    general(contacts, pkg, prepare(pkg, sequence, report), report))
}

/** Resolve editor parameters once. The same request can be passed to the
 * browser worker or the headless executable with an archived project. */
export function compileComponentSequence(pkg: PartPackage, sequence: unknown, report: Report = 'full',
  dependencies: readonly PartPackage[] = []) {
  const library = { packages: Object.freeze([...dependencies, pkg]) }
  const checkpoints = withProjectPackages(library, () => prepare(pkg, sequence, report))
  const part = checkpoints[0]!.part
  if (!isOipScript(pkg.behavior)) return { library, checkpoints }
  const project: ProjectJSON = {
    name: pkg.name, version: PROJECT_VERSION, scene: { version: SCENE_VERSION, parts: [part] },
    packages: withProjectPackages(library, () => [pkg, ...sequencePackages(pkg, sequence)]),
  }
  const intervals = checkpoints.map(({ part, steps, inputs, names }, i) => ({
    steps, inputs, select: names, ...(i > 0 && part !== checkpoints[i - 1]!.part && { params: part.params }),
  }))
  return { library, checkpoints, request: { project, intervals } }
}

/** Submit the complete sequence in one command, including parameter edits. */
export async function checkComponentSequence(pkg: PartPackage, sequence: unknown, report: Report = 'full',
  dependencies: readonly PartPackage[] = []) {
  const { library, checkpoints, request } = compileComponentSequence(pkg, sequence, report, dependencies)
  if (request) {
    const { webComponentSequence } = await import('./webProject')
    const result = await webComponentSequence(request.project, request.intervals)
    if (result) return evaluate(checkpoints, report, 'linked', result.hz, (_, i) => result.samples[i]!)
  }
  const contacts = await initContacts()
  return withProjectPackages(library, () => general(contacts, pkg, checkpoints, report))
}
