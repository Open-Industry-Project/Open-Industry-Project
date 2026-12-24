import { defineMessages, t } from '../../core/i18n'
import { partParamSpecs } from '../../core/packageParams'
import { isCargoPackage } from '../../core/parts/partPackage'
import { getPackage, listPackages } from '../../core/parts/partRegistry'
import { storesItems } from '../../core/parts/productCheck'
import {
  machineParameterErrors, machineParameterTargetKey, readMachineParameters,
  type MachineParameter, type MachineParameterTarget, type MachineParameterValue,
} from '../../core/scene/machineParameters'
import { AXES, applyMachineSettings, keepMachineConnections, machineLocalPosition, settingValue } from '../../core/scene/machineSettings'
import { allLinks } from '../../plc/machineControllers'
import { plcParameterSpec } from '../../plc/machineParameters'
import { machineTags } from '../../plc/machineProgram'
import type { ProgramSurface } from '../../plc/programSurface'
import { partDrivenInputs } from '../../plc/wiring'
import { machineVariableLabel, machineVariables, type MachineArray } from './machineVariables'
import type { EditorState, EditorStore } from '../store/store'
import { attachedProgram, deviceProgramSource, editable, projectPorts, selectedMachine, unchanged } from './machines'
import { packageName, shownSpec } from '../partText'

const M = defineMessages('machineSettings', {
  missing: 'Select a machine with a PLC program.',
  changed: 'The machine parameters changed. Reopen the editor and try again.',
  invalid: 'Choose a value within the limits of {field} for “{name}”.',
  integer: '“{name}” requires a whole number for {field}.',
  lost: 'A target of “{name}” is missing or already wired. Edit the parameter to choose another target.',
  cell: '{label} · row {row} · {column}',
  position: '{name} · Position {axis}',
  port: '{name} · Port offset {axis}',
  configure: 'Configure {machine}',
  save: 'Save machine parameter {name}',
  remove: 'Remove machine parameter {name}',
})

export interface MachineParameterOption {
  label: string
  name: string
  target: MachineParameterTarget
  kind: MachineParameter['kind']
  value: MachineParameterValue
  min?: number
  max?: number
  unit?: string
  choices?: string[]
  integer?: boolean
  array?: MachineArray
}

export function sameParameterTarget(a: MachineParameterTarget, b: MachineParameterTarget) {
  return machineParameterTargetKey(a) === machineParameterTargetKey(b)
}

/** Only properties declared by the equipment are writable. Tag fields, scene
 * references and executable step tables never become machine settings. */
export function machineParameterOptions(state: EditorState, root: string, plc?: {
  surface: ProgramSurface
  occupied?: readonly MachineParameterTarget[]
  checking?: readonly MachineParameter[]
}): MachineParameterOption[] {
  const program = attachedProgram(state, root)
  if (!program || !state.controller) throw new Error(t(M.missing))
  const parts = selectedMachine(state, root)
  const origin = parts.find(p => p.id === root)!
  const options: MachineParameterOption[] = []
  const axes = ['x', 'y', 'z'] as const
  for (const p of parts) {
    const pkg = p.type === 'part' ? getPackage(p.packageId) : undefined
    const name = p.name || pkg?.name || p.id
    if (p !== origin) {
      const xyz = machineLocalPosition(origin, p)
      for (const axis of axes) {
        const label = t(M.position, { name, axis: axis.toUpperCase() })
        options.push({ label, name: label, target: { kind: 'position', part: p.id, axis, scale: 1, offset: 0 },
          kind: 'number', unit: 'm', value: xyz[AXES[axis]] })
      }
    }
    if (p.type !== 'part' || !pkg) continue
    const specs = partParamSpecs(p)
    const bound = new Set(specs.flatMap(s => s.kind === 'tagRef' && s.setpointFor && (p.params[s.key] ?? s.default) ? [s.setpointFor] : []))
    // the list is read by a person, and `name` is what a new parameter is saved as
    const shownName = p.name || packageName(pkg)
    for (const spec of specs) {
      if (spec.hidden || bound.has(spec.key)) continue
      const target = { kind: 'part', part: p.id, key: spec.key } as const
      const shown = shownSpec(spec, pkg)
      const item = { label: shownName + ' · ' + shown.label, name: spec.label, target }
      const raw = p.params[spec.key]
      if (spec.kind === 'number') {
        options.push({ ...item, kind: 'number', min: spec.min, max: spec.max, unit: spec.unit,
          value: typeof raw === 'number' ? raw : spec.default })
      } else if (spec.kind === 'boolean' && !spec.imperialUnits) {
        options.push({ ...item, kind: 'boolean', value: typeof raw === 'boolean' ? raw : spec.whenAbsent ?? spec.default })
      } else if (spec.kind === 'text') {
        const value = typeof raw === 'string' ? raw : spec.default
        if (spec.product) {
          const units = !storesItems(pkg, spec.key)
          const choices = listPackages().filter(p => isCargoPackage(p) || (units && p.unit !== undefined)).map(p => p.id)
          if (choices.length) options.push({ ...item, kind: 'product', value: choices.includes(value) ? value : choices[0]!, choices })
        } else options.push({ ...item, kind: 'text', value })
      } else if (spec.kind === 'enum' && !spec.stamps) {
        options.push({ ...item, kind: 'enum', value: typeof raw === 'string' ? raw : spec.default,
          choices: spec.options.map(o => o.value) })
      } else if (spec.kind === 'numberList' && !spec.program && !spec.rowsOf) {
        const rows = Array.isArray(raw) ? raw : spec.default
        rows.forEach((values, row) => values.forEach((value, column) => {
          const title = (shown as typeof spec).cellLabels?.[column] ?? String(column + 1)
          const label = t(M.cell, { label: item.label, row: row + 1, column: title })
          options.push({ label, name: spec.cellLabels?.[column] ?? spec.label, target: { ...target, row, column },
            kind: 'number', value, min: spec.min, max: spec.max })
        }))
      }
    }
  }
  for (const port of program.ports ?? []) {
    if (!port.physical) continue
    for (const axis of axes) {
      const label = t(M.port, { name: port.name, axis: axis.toUpperCase() })
      options.push({ label, name: label, target: { kind: 'port', port: port.name, axis, scale: 1, offset: 0 },
        kind: 'number', value: port.physical.position[AXES[axis]], unit: 'm' })
    }
  }
  const writers = partDrivenInputs(state.scene.parts, new Map(plc?.surface.aliases), plc?.surface.arrayPorts)
  for (const link of allLinks(state.controller)) writers.add(link.to)
  for (const port of program.ports ?? []) for (const signal of port.signals ?? []) writers.add(program.name + '.' + signal.variable)
  const add = (name: string, type: string, label = name, array?: MachineArray) => {
    const spec = plcParameterSpec(type)
    if (!spec) return
    const value = spec.kind === 'boolean' ? false : spec.kind === 'text' ? '' : 0
    options.push({ label: label + ' · ' + type, name, target: { kind: 'plc', variable: name }, ...spec, value, ...(array && { array }) })
  }
  if (plc) {
    const prefix = program.name + '.'
    for (const t of plc.occupied ?? []) if (t.kind === 'plc') writers.add(prefix + t.variable)
    const requested = plc.checking?.flatMap(p => p.targets.flatMap(t => t.kind === 'plc' ? [t.variable] : []))
    for (const v of machineVariables(plc.surface, prefix, writers, requested)) {
      if (v.direction === 'input') add(v.name, v.type, machineVariableLabel(v), v.array)
    }
  } else {
    const used = new Set(Array.from(writers, name => name.toUpperCase()))
    const types = new Map<string, string>()
    for (const variable of machineTags(deviceProgramSource(state, program), program.type, types)) {
      const name = variable.name
      if (variable.length !== undefined || variable.direction !== 'input' || used.has((program.name + '.' + name).toUpperCase())) continue
      add(name, types.get(name)!)
    }
  }
  return options
}

function checkTargets(setting: MachineParameter, options: Map<string, MachineParameterOption>) {
  const { name, kind } = setting
  for (const target of setting.targets) {
    const option = options.get(machineParameterTargetKey(target))
    if (!option) throw new Error(t(M.lost, { name }))
    const error = { name, field: option.label }
    if (kind !== option.kind && !(option.kind === 'text' && (kind === 'enum' || kind === 'product'))) throw new Error(t(M.invalid, error))
    if (option.choices && setting.choices?.some(v => !option.choices!.includes(v))) throw new Error(t(M.invalid, error))
    for (const v of [setting.value, setting.default, setting.min, setting.max]) {
      if (v === undefined) continue
      const value = settingValue(v, target)
      if (typeof value !== 'number') continue
      if (option.integer && !Number.isInteger(value)) throw new Error(t(M.integer, error))
      if ((option.min !== undefined && value < option.min) || (option.max !== undefined && value > option.max)) throw new Error(t(M.invalid, error))
    }
  }
}

function commit(store: EditorStore, root: string, proposed: MachineParameter[], label: string, removing = false, surface?: ProgramSurface) {
  const state = store.getState()
  editable(state)
  const p = attachedProgram(state, root)
  const table = state.controller
  if (!p || !table) throw new Error(t(M.missing))
  const errors: string[] = []
  const settings = readMachineParameters(proposed, p.name, errors, p.ports ?? [])
  if (errors.length) throw new Error(errors.join('\n'))
  let parts = state.scene.parts, ports = p.ports
  if (!removing) {
    const issues = machineParameterErrors(settings, parts, root, ports)
    if (issues.length) throw new Error(issues.join('\n'))
    const choices = machineParameterOptions(state, root, surface && { surface, checking: settings })
    const options = new Map(choices.map(o => [machineParameterTargetKey(o.target), o]))
    for (const setting of settings) checkTargets(setting, options)
    const updated = applyMachineSettings(parts, root, ports, settings)
    parts = updated.parts
    ports = updated.ports
  }
  const { parameters: _parameters, ...rest } = p
  const machine = { ...rest, ...(ports && { ports }), ...(settings.length && { parameters: settings }) }
  const controller = { ...table, programs: table.programs.map(q => q === p ? machine : q) }
  if (ports !== p.ports || parts !== state.scene.parts) parts = keepMachineConnections(state.scene.parts, table, parts, controller, root)
  store.commitProgram(label, { controller }, parts !== state.scene.parts ? { scene: { ...state.scene, parts } } : undefined)
}

function indexed(settings: MachineParameter[]) {
  return settings.some(p => p.targets.some(t => t.kind === 'plc' && t.variable.includes('[')))
}

export async function saveMachineParameter(store: EditorStore, root: string, parameter: MachineParameter, previousName?: string) {
  const state = store.getState()
  editable(state)
  const program = attachedProgram(state, root)
  if (!program) throw new Error(t(M.missing))
  const settings = [...program.parameters ?? []]
  if (previousName === undefined) settings.push(parameter)
  else {
    const i = settings.findIndex(p => p.name === previousName)
    if (i < 0) throw new Error(t(M.changed))
    settings[i] = parameter
  }
  // Use compiled bounds and the project PLC's bare aliases when checking assignments.
  const surface = indexed(settings) || (!program.machinePlc && parameter.targets.some(target => target.kind === 'plc'))
    ? await projectPorts(state) : undefined
  if (surface) unchanged(store, state)
  commit(store, root, settings, t(M.save, { name: parameter.name }), false, surface)
}

export function removeMachineParameter(store: EditorStore, root: string, name: string) {
  const settings = attachedProgram(store.getState(), root)?.parameters
  if (!settings?.some(p => p.name === name)) throw new Error(t(M.changed))
  commit(store, root, settings.filter(p => p.name !== name), t(M.remove, { name }), true)
}

/** An Inspector apply is one undo step, including geometry, links and PLC values. */
export function configureMachine(store: EditorStore, root: string, values: Readonly<Record<string, MachineParameterValue>>, label?: string) {
  const state = store.getState()
  const p = attachedProgram(state, root)
  if (!p?.parameters || Object.keys(values).some(key => !p.parameters!.some(s => s.name === key))) throw new Error(t(M.changed))
  const settings = p.parameters.map(s => Object.hasOwn(values, s.name) ? { ...s, value: values[s.name]! } : s)
  const title = label ?? t(M.configure, { machine: p.name })
  if (!indexed(settings)) return commit(store, root, settings, title)
  return projectPorts(state).then(surface => {
    unchanged(store, state)
    commit(store, root, settings, title, false, surface)
  })
}
