// Equipment uses stable public tags. The PLC owns its program, local names and tasks.
import type { Controller, ControllerLink, ControllerProgram, ControllerTask } from '../../core/controller'
import { isKnownDialect } from '../../core/dialect'
import { defineMessages, t } from '../../core/i18n'
import { controllerOf, controllerTag, isControllerName, spelledAs } from '../../core/io/controllerTag'
import { variableLengthFits } from '../../core/io/plcVariables'
import { tagUses } from '../../core/parts/partDuplicate'
import { partFingerprint } from '../../core/parts/partOrigin'
import { definitionsUsedBy } from '../../core/parts/partPackage'
import { getPackage, registerPackage } from '../../core/parts/partRegistry'
import { subtreeIds } from '../../core/scene/hierarchy'
import { machineProducts } from '../../core/scene/machineParameters'
import { cloneMachine, machineParts, machineSignals, machineTagNames, wireMachine } from '../../core/scene/machineLayout'
import { withoutConnections, withoutMachineParts } from '../../core/scene/machineReferences'
import type { PartInstance } from '../../core/types'
import { arrayPort } from '../../plc/arrayPorts'
import { declaresConfiguration, defaultController, plcOfProgram, programTypes } from '../../plc/controller'
import { programNameError } from '../../plc/controllerEdits'
import { parseDocument } from '../../plc/document'
import { KEYWORDS } from '../../plc/keywords'
import { validateProgramLinks } from '../../plc/link/plcAliases'
import { allLinks } from '../../plc/machineControllers'
import { machineSource, machineTags, mergeMachineSource } from '../../plc/machineProgram'
import { assertMachineAssembly } from '../../plc/machineInterfaces'
import { machineAliases, type ProgramSurface } from '../../plc/programSurface'
import { partDrivenInputs, wiredBindings } from '../../plc/wiring'
import { readMachineFile, writeMachineArchive, type MachineFile } from '../project/machineFile'
import { saveBlob } from '../project/projectFile'
import type { EditorState, EditorStore } from '../store/store'
import { factsForEdit } from './programWorkerClient'
import { blockOffset } from './stReveal'
import { freshMachinePlc, isMachineGroup, machineNameAllocator, reservedPlcs, unusedMachineName } from './machineName'
import { copyTask, machineSchedule, placeMachineSchedule, type MachineSchedule } from './machineCopies'
import { bindLocal, deviceFor, deviceProgramSource, importedSchedule, moveBinding, withDevice } from './machineDevices'

export { freshMachinePlc, isMachineGroup }
export { availableDevicePrograms, deviceProgramSource } from './machineDevices'

const M = defineMessages('machine', {
  stopped: 'Stop the simulation and return to the editable project before changing a machine.',
  controller: 'A machine needs an editable IEC program on the built-in controller.',
  config: 'Move the written configuration into the PLC task table first.',
  changed: 'The project changed while checking the machine. Try again.',
  root: 'Select one part or group as the machine root.',
  nested: 'Machines cannot overlap. Select the attached root or detach its program first.',
  missing: 'This part has no attached PLC program.',
  scheduled: 'Choose a program on a periodic task of the built-in controller.',
  invalid: 'The PLC program could not be checked. Fix the program or try again.',
  definition: 'The project uses a different version of {id}. Resolve the part conflict before importing.',
  single: 'Supply one named PROGRAM with its local definitions.',
  map: 'Map {tag} to a variable of the attached program.',
  direction: 'The direction of {tag} does not match {name}.',
  type: 'The part expects {expected} on {tag}. The PLC declares {actual}.',
  array: 'Map {tag} to an array covering indices 0 through {last}.',
  scalar: 'Map {tag} to a scalar variable.',
  changeType: 'Reassigning {tag} would change its type from {expected} to {actual}.',
  duplicate: 'Two machine signals would drive {name}. Choose a separate input.',
  collision: 'The tag {tag} is already wired outside this machine. Choose another instance name.',
  attached: 'Attach {name} to machine',
  imported: 'Import machine {name}',
  detached: 'Detach machine {name}',
  connected: 'Connect machine I/O',
  assign: 'Assign PLC to {name}',
  plcName: 'A PLC name needs 1 to 32 letters, digits or underscores and cannot start with a digit.',
  reserved: 'A controller named {name} already exists in the project. Choose a different PLC name.',
  private: 'Move the part wiring for {tag} to a machine signal before switching PLCs.',
  delay: 'Remove the connection delay before assigning both machines to the same PLC.',
  owned: 'Use Disconnect on the machine connection to remove its PLC links together.',
})

export type MachineSignal = ReturnType<typeof machineSignals>[number]
export type MachineTag = ReturnType<typeof machineTags>[number]
type Program = ControllerProgram & { type: string }
export type MachineProgram = Program & { machineRoot: string }

export function attachedProgram(s: EditorState, root: string): MachineProgram | undefined {
  return s.controller?.programs.find((p): p is MachineProgram => p.machineRoot === root && !!p.type)
}

export function machineTable(s: EditorState): Controller {
  return s.controller ?? defaultController(s.stProgram, s.stScanMs)
}

function taskOf(table: Controller, p: ControllerProgram) {
  if (plcOfProgram(table, p) !== undefined) return undefined
  return table.tasks.find((task) => !task.plc && task.name.toUpperCase() === p.task?.toUpperCase())
}

export function availablePrograms(table: Controller): Program[] {
  return table.programs.filter((p): p is Program => !!p.type && !p.machineRoot && !!taskOf(table, p))
}

export function editable(s: EditorState): void {
  if (s.readOnly || s.running || s.packageEdit) throw new Error(t(M.stopped))
  if (s.plcModule || s.plcModuleHeld || !isKnownDialect(s.stDialect) || s.externalPlc.enabled) throw new Error(t(M.controller))
  if (declaresConfiguration(s.stProgram)) throw new Error(t(M.config))
}

export function unchanged(store: EditorStore, s: EditorState): void {
  const now = store.getState()
  editable(now)
  if (s.scene !== now.scene || s.controller !== now.controller || s.stProgram !== now.stProgram ||
      s.stScanMs !== now.stScanMs || s.userPackages !== now.userPackages) throw new Error(t(M.changed))
}

export function selectedMachine(s: EditorState, root: string): PartInstance[] {
  const part = s.scene.parts.find((p) => p.id === root)
  if (!part || (part.type !== 'part' && part.type !== 'group')) throw new Error(t(M.root))
  const parts = machineParts(s.scene.parts, root)
  const others = (s.controller?.programs ?? []).flatMap((p) => p.machineRoot && p.machineRoot !== root ? [p.machineRoot] : [])
  if (others.length && (parts.some((p) => others.includes(p.id)) || subtreeIds(s.scene.parts, others).includes(root))) {
    throw new Error(t(M.nested))
  }
  return parts
}

function identifier(raw: string): string {
  const id = raw.replace(/[^a-zA-Z0-9_]/g, '_')
  return /^[a-zA-Z]/.test(id) && !KEYWORDS.has(id.toUpperCase()) ? id : 'M_' + id
}

export function freshName(raw: string, taken: string[]): string {
  return unusedMachineName(identifier(raw), taken)
}

/** Seed a PROGRAM from the selected equipment's configured signals. The user can
 * change the generated names or the mapping before committing either. */
export function starterProgram(s: EditorState, root: string, signals: MachineSignal[]) {
  const part = s.scene.parts.find((p) => p.id === root)
  const type = freshName(part?.name || 'Machine', programTypes(s.stProgram))
  const allocate = machineNameAllocator()
  const mapping = new Map<string, string>()
  const sections = { input: [] as string[], output: [] as string[] }
  for (const sig of signals) {
    const name = allocate(identifier(sig.tag.split('.').at(-1) || 'Signal'))
    mapping.set(sig.tag, name)
    const range = sig.length ? `ARRAY[0..${sig.length - 1}] OF ` : ''
    sections[sig.direction].push('    ' + name + ' : ' + range + (sig.stType ?? 'BOOL') + ';')
  }
  const text = ['PROGRAM ' + type]
  if (sections.input.length) text.push('VAR_INPUT', ...sections.input, 'END_VAR')
  if (sections.output.length) text.push('VAR_OUTPUT', ...sections.output, 'END_VAR')
  if (!signals.length) text.push('VAR_INPUT', '    Start : BOOL;', 'END_VAR', 'VAR_OUTPUT', '    Ready : BOOL;', 'END_VAR')
  text.push('', 'END_PROGRAM')
  return { source: text.join('\n'), mapping, type }
}

export function singleType(source: string): string {
  const types = programTypes(source)
  if (types.length !== 1) throw new Error(t(M.single))
  return types[0]!
}

async function inspect(source: string, controller: Controller, s: EditorState): Promise<ProgramSurface> {
  const { facts } = await factsForEdit({
    source, controller, scanMs: s.stScanMs, compose: true, tags: {}, defaultName: s.externalPlc.mainName,
    simulated: s.externalPlc.controllers.filter((c) => c.runsOn === 'app').map((c) => c.name),
  })
  const problem = facts.check.source.find((d) => !d.severity)?.message ?? facts.check.controller[0] ?? facts.main?.error?.message
  if (problem || !facts.main?.surface) throw new Error(problem || t(M.invalid))
  return facts.main.surface
}

function addInstance(table: Controller, type: string, root: string, name: string, plc: string, scan: ControllerTask): Controller {
  const reason = programNameError(table, -1, name)
  if (reason) throw new Error(reason)
  const tasks = [...table.tasks]
  const task = copyTask(tasks, scan, name)
  return {
    ...table, tasks,
    programs: [...table.programs, { name, type, task, machineRoot: root, machinePlc: plc }],
  }
}

function assignPlc(table: Controller, source: string, p: MachineProgram, machinePlc: string | null, local?: string) {
  const prior = taskOf(table, p)
  if (!prior) throw new Error(t(M.scheduled))
  const plcByRoot = new Map(table.programs.map((q) => [q.machineRoot, q === p ? machinePlc : q.machinePlc ?? null]))
  if (table.connections?.some((c) => c.delayMs && (c.a.root === p.machineRoot || c.b.root === p.machineRoot) &&
      plcByRoot.get(c.a.root) === plcByRoot.get(c.b.root))) throw new Error(t(M.delay))
  const moved = moveBinding(table, source, p, machinePlc, prior, local)
  const shared = table.programs.some((other) => other !== p && other.task?.toUpperCase() === prior.name.toUpperCase())
  const tasks = table.tasks.map((task) => task === prior && !shared ? { ...moved.task, name: prior.name } : task)
  const task = shared ? copyTask(tasks, moved.task, p.name) : prior.name
  const programs = table.programs.map((q) => q === p ? { ...p, type: moved.type, task, machinePlc } : q)
  return { controller: { ...moved.table, tasks, programs }, source: moved.source }
}

/** A bound program changes its public address. Its PLC's internal links keep
 * their local spelling, while equipment and network links move together. */
function readdress(table: Controller, parts: PartInstance[], from: string, to: string) {
  const prefix = from.toUpperCase() + '.'
  const rename = (tag: string) => tag.toUpperCase().startsWith(prefix) ? to + tag.slice(from.length) : tag
  const map = new Map<string, string>()
  for (const tag of machineTagNames(parts)) {
    const name = rename(tag)
    if (tag !== name) map.set(tag, name)
  }
  if (map.size) {
    const writers = partDrivenInputs(parts, new Map())
    for (const [prior, name] of map) {
      if (writers.has(prior) && writers.has(name)) throw new Error(t(M.duplicate, { name }))
    }
    parts = wireMachine(parts, map)
  }
  if (table.links?.length) table = { ...table, links: table.links.map((l) => ({ ...l, from: rename(l.from), to: rename(l.to) })) }
  return { controller: table, parts }
}

/** Return any compiled surface needed for the edit so a CLI report can reuse it. */
export async function setMachinePlc(store: EditorStore, root: string, plc: string | null, label?: string, local?: string): Promise<ProgramSurface | undefined> {
  const s = store.getState()
  editable(s)
  const p = attachedProgram(s, root)
  if (!p || !s.controller) throw new Error(t(M.missing))
  if (plc !== null && !isControllerName(plc)) throw new Error(t(M.plcName))
  const known = s.controller.programs.flatMap((q) => q.machinePlc ? [q.machinePlc] : [])
  for (const device of s.controller.devices ?? []) known.push(device.name)
  const name = plc === null ? null : spelledAs(plc, known)
  if (p.machinePlc === name && local === undefined) return
  if (name && !known.includes(name) && reservedPlcs(s).some((n) => n.toLowerCase() === name.toLowerCase())) {
    throw new Error(t(M.reserved, { name }))
  }
  if (local !== undefined && !name) throw new Error(t(M.scheduled))
  const next = assignPlc(s.controller, s.stProgram, p, name, local)
  let parts = s.scene.parts
  let checked: ProgramSurface | undefined
  if (p.machinePlc && name !== p.machinePlc) {
    const privateTag = machineTagNames(selectedMachine(s, root)).find((tag) => controllerOf(tag) === p.machinePlc)
    if (privateTag) throw new Error(t(M.private, { tag: privateTag }))
  }
  if (local !== undefined) {
    const moved = next.controller.programs.find((q) => q.name === p.name)!
    const priorTypes = new Map<string, string>()
    const types = new Map<string, string>()
    const prior = new Map(machineTags(deviceProgramSource(s, p), p.type, priorTypes).map(v => [v.name, v]))
    const vars = machineTags(deviceProgramSource({ stProgram: next.source, controller: next.controller }, moved), moved.type!, types)
    const byName = new Map(vars.map(v => [v.name, v]))
    const changed = readdress(next.controller, parts, controllerTag(name, local), p.name)
    parts = changed.parts
    next.controller = changed.controller
    const pending = new Map<string, number>()
    const indexed = new Set<string>()
    // Outside equipment can be wired directly to a machine signal without a port.
    const checkUse = (tag: string, length?: number) => {
      if (!tag.startsWith(p.name + '.')) return
      const field = tag.slice(p.name.length + 1)
      const prev = prior.get(field)
      const dest = byName.get(field)
      if (!dest) throw new Error(t(M.map, { tag }))
      if (prev && prev.direction !== dest.direction) throw new Error(t(M.direction, { tag, name: field }))
      if (dest.length === null && length !== undefined) pending.set(tag, Math.max(length, pending.get(tag) ?? 0))
      else if (dest.length === null || !variableLengthFits(dest.length, length)) throw shapeError(tag, length)
      const expected = priorTypes.get(field)
      const actual = types.get(field)!
      if (expected && expected !== actual) throw new Error(t(M.changeType, { tag, expected, actual }))
    }
    const check = (tag: string, length?: number) => {
      if (length === undefined && tag.startsWith(p.name + '.') && tag.includes('[')) indexed.add(tag)
      else checkUse(tag, length)
    }
    for (const part of parts) for (const { tag, length } of tagUses(part)) check(tag, length)
    for (const link of allLinks(next.controller)) {
      check(link.from)
      check(link.to)
    }
    for (const port of p.ports ?? []) for (const signal of port.signals ?? []) check(p.name + '.' + signal.variable)
    for (const setting of p.parameters ?? []) for (const target of setting.targets) {
      if (target.kind === 'plc') check(p.name + '.' + target.variable)
    }
    if (indexed.size) {
      // Whole equipment banks require index zero. A named cell needs only its own
      // index, including for nonzero bounds, constant expressions and record fields.
      const before = await projectPorts(s)
      checked = await inspect(next.source, next.controller, s)
      unchanged(store, s)
      for (const tag of indexed) {
        const field = tag.slice(p.name.length + 1)
        const declaration = (surface: ProgramSurface, types: Map<string, string>): MachineTag | undefined => {
          const port = arrayPort(surface.arrayPorts, tag)
          if (!port || !tag.startsWith(port.name + '[')) return
          types.set(field, port.type)
          return { name: field, direction: port.dir === 'in' ? 'input' : port.dir === 'out' ? 'output' : 'local' }
        }
        const old = declaration(before, priorTypes)
        if (old) prior.set(field, old)
        const cell = declaration(checked, types)
        if (!cell) throw new Error(t(M.map, { tag }))
        vars.push(cell)
        byName.set(field, cell)
        checkUse(tag)
      }
    }
    const signals = machineSignals(machineParts(parts, root)).filter(({ tag }) => !controllerOf(tag))
    const map = new Map(signals.map(({ tag }) => [tag, tag.slice(p.name.length + 1)]))
    bindings(signals, vars, p.name, map)
    const checkEndpoint = (tag: string, direction: MachineTag['direction']) => {
      if (!tag.startsWith(p.name + '.')) return
      const v = byName.get(tag.slice(p.name.length + 1))
      if (!v || v.length !== undefined || v.direction !== direction) throw new Error(t(M.map, { tag }))
    }
    const writers = partDrivenInputs(parts, new Map())
    for (const setting of p.parameters ?? []) for (const target of setting.targets) {
      if (target.kind !== 'plc') continue
      const tag = p.name + '.' + target.variable
      checkEndpoint(tag, 'input')
      if (writers.has(tag)) throw new Error(t(M.duplicate, { name: tag }))
      writers.add(tag)
    }
    for (const { from, to } of allLinks(next.controller)) {
      checkEndpoint(from, 'output')
      checkEndpoint(to, 'input')
      if (writers.has(to)) throw new Error(t(M.duplicate, { name: to }))
      writers.add(to)
    }
    for (const port of p.ports ?? []) for (const signal of port.signals ?? []) {
      const v = byName.get(signal.variable)
      if (!v || v.length !== undefined || v.direction === 'local') throw new Error(t(M.map, { tag: signal.variable }))
    }
    if (pending.size) {
      checked ??= await inspect(next.source, next.controller, s)
      unchanged(store, s)
      for (const [tag, length] of pending) checkedRange(checked, tag, length)
    }
  }
  store.commitProgram(label ?? t(M.assign, { name: p.name }), next, parts === s.scene.parts ? undefined : { scene: { ...s.scene, parts } })
  return checked
}

function shapeFits(sig: MachineSignal, v: MachineTag) {
  return v.length === null ? sig.length !== undefined : variableLengthFits(v.length, sig.length)
}

function shapeError(tag: string, length?: number) {
  return new Error(length ? t(M.array, { tag, last: length - 1 }) : t(M.scalar, { tag }))
}

function checkedRange(surface: ProgramSurface, name: string, length: number, tag = name) {
  const range = arrayPort(surface.arrayPorts, name + '[0]')
  if (!range || range.hi < length - 1) throw shapeError(tag, length)
  return range
}

export function canMapSignal(sig: MachineSignal, v: MachineTag) {
  return (v.direction === 'local' || v.direction === sig.direction) && shapeFits(sig, v)
}

export function signalMapping(signals: MachineSignal[], vars: MachineTag[], overrides: ReadonlyMap<string, string>, starter?: ReadonlyMap<string, string>) {
  const byName = new Map(vars.map(v => [v.name.toUpperCase(), v]))
  const mapping = new Map<string, string>()
  for (const signal of signals) {
    const { tag } = signal
    const seed = starter?.get(tag)
    const preferred = seed && byName.get(seed.toUpperCase())
    const v = preferred || byName.get(tag.slice(tag.lastIndexOf('.') + 1).toUpperCase())
    mapping.set(tag, overrides.get(tag) ?? (v && canMapSignal(signal, v) ? v.name : ''))
  }
  return mapping
}

function bindings(signals: MachineSignal[], vars: MachineTag[], instance: string, mapping: ReadonlyMap<string, string>) {
  const wires = new Map<string, string>()
  const driven = new Set<string>()
  const byName = new Map(vars.map(v => [v.name.toUpperCase(), v]))
  for (const sig of signals) {
    const name = mapping.get(sig.tag)
    const v = name && byName.get(name.trim().toUpperCase())
    if (!v) throw new Error(t(M.map, { tag: sig.tag }))
    if (v.direction !== 'local' && v.direction !== sig.direction) throw new Error(t(M.direction, { tag: sig.tag, name: v.name }))
    if (!shapeFits(sig, v)) throw shapeError(sig.tag, sig.length)
    if (sig.direction === 'input') {
      if (driven.has(v.name)) throw new Error(t(M.duplicate, { name: v.name }))
      driven.add(v.name)
    }
    wires.set(sig.tag, instance + '.' + v.name)
  }
  return wires
}

function checkTypes(surface: ProgramSurface, signals: MachineSignal[], wires: ReadonlyMap<string, string>) {
  const inputs = new Set(surface.inputs)
  const outputs = new Set(surface.outputs)
  const locals = new Set(surface.bindable)
  for (const { tag, stType, direction, length } of signals) {
    const name = wires.get(tag)
    if (!name) throw new Error(t(M.map, { tag }))
    const range = length && checkedRange(surface, name, length, tag)
    const actual = range ? range.type : surface.vars[name]?.type
    if (!actual) throw new Error(t(M.map, { tag }))
    const mismatch = range ? range.dir && range.dir !== (direction === 'input' ? 'in' : 'out')
      : controllerOf(name) && !locals.has(name) && !(direction === 'input' ? inputs : outputs).has(name)
    if (mismatch) throw new Error(t(M.direction, { tag, name }))
    const kind = (type: string) => type === 'BOOL' ? 'bool' : type === 'STRING' || type === 'WSTRING' ? 'string' : 'number'
    if (stType && kind(stType) !== kind(actual)) throw new Error(t(M.type, { tag, expected: stType, actual }))
  }
}

/** Never let a foreign tag bind to an existing part in the destination. Check the
 * complete group before adding its packages to the project's registry. */
async function checkSchedule(s: EditorState, parts: PartInstance[], library: MachineFile['library'], source: string, schedule: MachineSchedule) {
  const surface = await inspect(source, schedule, s)
  const signals = machineSignals(parts, library)
  const declarations = new Map<string, MachineTag[]>()
  const wires = new Map<string, string>()
  const devices = new Set(schedule.devices?.map((d) => d.name))
  for (const { tag } of signals) {
    const device = controllerOf(tag)
    if (device && devices.has(device)) wires.set(tag, tag)
  }
  for (const p of schedule.programs) {
    const key = (p.machinePlc ?? '') + '.' + p.type
    const code = deviceProgramSource({ controller: schedule, stProgram: source }, p)
    const vars = declarations.get(key) ?? machineTags(code, p.type!)
    declarations.set(key, vars)
    const own = signals.filter((sig) => sig.tag.startsWith(p.name + '.'))
    const map = new Map(own.map(({ tag }) => [tag, tag.slice(p.name.length + 1)]))
    for (const [tag, name] of bindings(own, vars, p.name, map)) wires.set(tag, name)
  }
  checkTypes(surface, signals, wires)
  assertMachineAssembly(parts, schedule, surface)
  validateProgramLinks(surface, allLinks(schedule), signals.filter((s) => s.direction === 'input').map((s) => s.tag))
  return signals
}

export async function projectPorts(s: EditorState): Promise<ProgramSurface> {
  return inspect(s.stProgram, machineTable(s), s)
}

export async function connectPorts(store: EditorStore, links: ControllerLink[]): Promise<void> {
  const s = store.getState()
  editable(s)
  const { links: previous = [], ...table } = machineTable(s)
  const grouped = (items: ControllerLink[]) => items.filter((l) => l.connection).map((l) => [l.connection, l.from, l.to])
  if (JSON.stringify(grouped(links)) !== JSON.stringify(grouped(previous))) throw new Error(t(M.owned))
  // Keep disconnect available when an edit has broken more than one connection.
  const removing = links.length < previous.length && links.every((link) => previous.includes(link))
  if (links.length && !removing) {
    const surface = await projectPorts(s)
    wiredBindings(s.scene.parts, surface, allLinks({ ...table, links }))
    assertMachineAssembly(s.scene.parts, { ...table, links }, surface)
  }
  unchanged(store, s)
  store.commitProgram(t(M.connected), { controller: links.length ? { ...table, links } : table })
}

async function lineParts(s: EditorState, table: Controller, added: string, exclude: ReadonlySet<string>) {
  let line = s.scene.parts.filter((p) => !exclude.has(p.id))
  const prefix = (added + '.').toUpperCase()
  const tags = machineTagNames(line)
  const clash = tags.find((tag) => tag.toUpperCase().startsWith(prefix))
  if (clash) throw new Error(t(M.collision, { tag: clash }))
  // When a second instance starts, the first loses its bare aliases. Use the
  // runtime's alias table to preserve every existing binding, including defaults.
  if (table.programs.filter((p) => !plcOfProgram(table, p)).length === 1 && s.stProgram.trim()) {
    const old = await inspect(s.stProgram, table, s)
    const aliases = machineAliases(old, tags)
    if (aliases.size) line = wireMachine(line, aliases)
  }
  return line
}

export type Attachment =
  | { existing: string }
  | { device: string; local: string; name: string }
  | { source: string; name: string }

export async function attachMachine(store: EditorStore, root: string, choice: Attachment, mapping: ReadonlyMap<string, string>, label?: string): Promise<MachineProgram> {
  const s = store.getState()
  editable(s)
  const parts = selectedMachine(s, root)
  if (attachedProgram(s, root)) throw new Error(t(M.nested))
  const table = machineTable(s)
  let controller: Controller
  const source = s.stProgram
  let line = s.scene.parts
  if ('existing' in choice) {
    const p = availablePrograms(table).find((p) => p.name === choice.existing)
    if (!p) throw new Error(t(M.scheduled))
    const attached = { ...p, machineRoot: root }
    const scheduled = { ...table, programs: table.programs.map((q) => q === p ? attached : q) }
    controller = assignPlc(scheduled, source, attached, freshMachinePlc(table, p.name, reservedPlcs(s))).controller
  } else {
    const name = choice.name.trim()
    if ('device' in choice) {
      const d = table.devices?.find((device) => device.name === choice.device)
      if (!d) throw new Error(t(M.scheduled))
      const bound = bindLocal(d, choice.local, name)
      controller = addInstance(withDevice(table, bound.device), bound.type, root, name, d.name, bound.task)
    } else {
      const type = singleType(choice.source)
      const d = deviceFor(choice.source, freshMachinePlc(table, name, reservedPlcs(s)), name, type, s.stScanMs)
      controller = addInstance(withDevice(table, d), type, root, name, d.name, d.tasks[0]!)
    }
    line = await lineParts(s, table, name, new Set(parts.map((p) => p.id)))
  }
  const p = controller.programs.find((p) => p.machineRoot === root) as MachineProgram
  const code = deviceProgramSource({ controller, stProgram: source }, p)
  const signals = machineSignals(parts)
  const mapped = new Map(mapping)
  const keep = new Set<string>()
  if ('device' in choice) {
    const prefix = controllerTag(choice.device, choice.local) + '.'
    for (const { tag } of signals) {
      if (mapped.get(tag) || controllerOf(tag) !== choice.device) continue
      if (tag.startsWith(prefix)) mapped.set(tag, tag.slice(prefix.length))
      else keep.add(tag)
    }
    const changed = readdress(controller, line, controllerTag(choice.device, choice.local), p.name)
    controller = changed.controller
    line = changed.parts
  }
  const wires = bindings(signals.filter(({ tag }) => !keep.has(tag)), machineTags(code, p.type), p.name, mapped)
  for (const tag of keep) wires.set(tag, tag)
  const wired = wireMachine(parts, wires)
  const byId = new Map([...line, ...wired].map((p) => [p.id, p]))
  const scene = { ...s.scene, parts: s.scene.parts.map((part) => {
    const next = byId.get(part.id)!
    return part.id === root && part.parent ? { ...next, parent: part.parent } : next
  }) }
  const surface = await inspect(source, controller, s)
  checkTypes(surface, signals, wires)
  const links = allLinks(controller)
  if (links.length) wiredBindings(scene.parts, surface, links)
  assertMachineAssembly(scene.parts, controller, surface)
  unchanged(store, s)
  store.commitProgram(label ?? t(M.attached, { name: p.name }), { source, controller }, { scene })
  return p
}

export function detachMachine(store: EditorStore, root: string): void {
  const s = store.getState()
  editable(s)
  const p = attachedProgram(s, root)
  if (!p || !s.controller) throw new Error(t(M.missing))
  const local = s.controller.devices?.find((d) => d.name === p.machinePlc)?.programs.find((q) => q.binding === p.name)
  if (local) {
    const unlinked = withoutConnections(s.controller, (c) => c.a.root === root || c.b.root === root)
    const changed = readdress(unlinked, s.scene.parts, p.name, controllerTag(p.machinePlc!, local.name))
    const controller = withoutMachineParts(changed.controller, new Set([root]))
    store.commitProgram(t(M.detached, { name: p.name }), { controller }, { scene: { ...s.scene, parts: changed.parts } })
    return
  }
  const programs = s.controller.programs.map((q) => {
    if (q !== p) return q
    const { machineRoot: _root, machinePlc: _plc, ports: _ports, parameters: _parameters, ...rest } = q
    return rest
  })
  const table = withoutConnections(s.controller, (c) => c.a.root === root || c.b.root === root)
  store.commitProgram(t(M.detached, { name: p.name }), { controller: { ...table, programs } })
}

export async function exportMachine(s: EditorState, root: string): Promise<Uint8Array> {
  editable(s)
  const table = s.controller
  if (!table) throw new Error(t(M.missing))
  const parts = isMachineGroup(s, root) ? machineParts(s.scene.parts, root) : selectedMachine(s, root)
  const ids = new Set(parts.map((p) => p.id))
  const programs = table.programs.filter((p): p is MachineProgram => !!p.type && !!p.machineRoot && ids.has(p.machineRoot))
  if (!programs.length) throw new Error(t(M.missing))
  if (programs.some((p) => !taskOf(table, p))) throw new Error(t(M.scheduled))
  const schedule = machineSchedule(table, programs)
  const global = programs.filter((p) => !schedule.devices?.some((d) => d.name === p.machinePlc))
  const source = global.length ? machineSource(s.stProgram, global.map((p) => p.type)) : ''
  await checkSchedule(s, parts, s.userPackages, source, schedule)
  return writeMachineArchive(parts, s.userPackages, source, exportName(s, root), schedule)
}

function exportName(s: EditorState, root: string) {
  return attachedProgram(s, root)?.name ?? identifier(s.scene.parts.find((part) => part.id === root)?.name || 'Machine')
}

export async function downloadMachine(s: EditorState, root: string): Promise<void> {
  const bytes = await exportMachine(s, root)
  saveBlob(new Blob([bytes as BlobPart], { type: 'application/zip' }), exportName(s, root) + '.oipmachine')
}

export async function importMachine(store: EditorStore, bytes: Uint8Array): Promise<MachineProgram> {
  const s = store.getState()
  editable(s)
  const file = await readMachineFile(bytes)
  const { library } = file
  // Only a part this project has can conflict. One the app merely offers gives way to the machine's own copy, as it
  // does to a project's, so a machine file still imports after an app update changes a built-in it carries.
  const held = new Set([
    ...s.userPackages,
    ...definitionsUsedBy(s.scene.parts, getPackage, machineProducts(s.controller ?? undefined)),
  ].map((pkg) => pkg.id))
  const incoming = library.filter((pkg) => {
    const current = held.has(pkg.id) ? getPackage(pkg.id) : undefined
    if (current && partFingerprint(current) !== partFingerprint(pkg)) throw new Error(t(M.definition, { id: pkg.id }))
    return !s.userPackages.some((p) => p.id === pkg.id)
  })
  const { schedule, source: lineCode } = importedSchedule(file.controller, file.source)
  const types = schedule.programs.filter((p) => p.machinePlc === null).map((p) => p.type!)
  const source = lineCode ? mergeMachineSource(s.stProgram, lineCode, types) : s.stProgram
  const table = machineTable(s)
  const cloned = cloneMachine(file.parts, file.root, s.scene.parts, library)
  const placedIds = new Map(file.parts.map((part, i) => [part.id, cloned.parts[i]!.id]))
  const signals = await checkSchedule(s, file.parts, library, lineCode, schedule)
  const { table: controller, mapped } = placeMachineSchedule(
    table, schedule, machineTagNames(s.scene.parts), (id) => placedIds.get(id)!, 'import', reservedPlcs(s),
  )
  const program = controller.programs[table.programs.length] as MachineProgram
  const placed = wireMachine(cloned.parts, new Map(signals.map(({ tag }) => [tag, mapped(tag)])), library)
  const line = await lineParts(s, table, program.name, new Set())
  const surface = await inspect(source, controller, s)
  assertMachineAssembly([...line, ...placed], controller, surface)
  unchanged(store, s)
  for (const pkg of incoming) {
    registerPackage(pkg, true)
    store.addUserPackage(pkg)
  }
  const embedded = new Map((s.scene.packages ?? []).map((pkg) => [pkg.id, pkg]))
  for (const pkg of library) embedded.set(pkg.id, getPackage(pkg.id)!)
  const scene = { ...s.scene, parts: [...line, ...placed], packages: [...embedded.values()] }
  store.commitProgram(t(M.imported, { name: program.name }), { source, controller }, { scene })
  store.select(cloned.root)
  return program
}

export function editMachine(store: EditorStore, type: string, plc?: string | null): void {
  const s = store.getState()
  const d = s.controller?.devices?.find(q => q.name === plc)
  const source = d?.source ?? s.stProgram
  store.setState({ editingPlc: d?.name ?? null })
  const blocks = parseDocument(source).blocks
  const i = blocks.findIndex((b) => b.kind === 'programPou' && b.name.toUpperCase() === type.toUpperCase())
  store.revealPanel('st')
  store.revealStOffset(blockOffset(source, blocks, i))
}
