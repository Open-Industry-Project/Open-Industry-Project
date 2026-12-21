import type { Controller } from '../controller'
import { MACHINE_VARIABLE } from '../machinePlc'
import type { PartInstance } from '../types'
import { isAncestor, partsById } from './hierarchy'
import type { MachinePort } from './machinePorts'

export type MachineParameterValue = number | boolean | string
type Axis = 'x' | 'y' | 'z'

/** Position is relative to the machine root. Port offsets are relative to the physical anchor. */
export type MachineParameterTarget =
  | { kind: 'plc'; variable: string }
  | { kind: 'part'; part: string; key: string; row?: number; column?: number; scale?: number; offset?: number }
  | { kind: 'position'; part: string; axis: Axis; scale: number; offset: number }
  | { kind: 'port'; port: string; axis: Axis; scale: number; offset: number }

/** Each placement owns its settings. Reset uses the author's default, even on a configured copy. */
export interface MachineParameter {
  name: string
  kind: 'number' | 'boolean' | 'text' | 'enum' | 'product'
  value: MachineParameterValue
  default: MachineParameterValue
  min?: number
  max?: number
  unit?: string
  choices?: string[]
  targets: MachineParameterTarget[]
}

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const name = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const index = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function readTarget(raw: unknown, numeric: boolean): MachineParameterTarget | undefined {
  if (!record(raw)) return
  const { kind, variable, part, key, row, column, scale, offset, axis, port } = raw
  if (kind === 'plc' && name(variable) && MACHINE_VARIABLE.test(variable)) return { kind, variable }
  if (kind === 'part' && name(part) && name(key)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) return
    const target: MachineParameterTarget = { kind, part, key }
    if (row !== undefined || column !== undefined) {
      if (!numeric || !index(row) || !index(column)) return
      target.row = row
      target.column = column
    }
    if (scale !== undefined) {
      if (!numeric || !finite(scale)) return
      target.scale = scale
    }
    if (offset !== undefined) {
      if (!numeric || !finite(offset)) return
      target.offset = offset
    }
    return target
  }
  if (!numeric || !finite(scale) || !finite(offset) || (axis !== 'x' && axis !== 'y' && axis !== 'z')) return
  if (kind === 'position' && name(part)) return { kind, part, axis, scale, offset }
  if (kind === 'port' && name(port)) return { kind, port, axis, scale, offset }
}

export function machineParameterTargetKey(t: MachineParameterTarget): string {
  switch (t.kind) {
    case 'plc': return JSON.stringify([t.kind, t.variable.toUpperCase()])
    case 'part': return JSON.stringify([t.kind, t.part, t.key, t.row, t.column])
    case 'port': return JSON.stringify([t.kind, t.port, t.axis])
    case 'position': return JSON.stringify([t.kind, t.part, t.axis])
  }
}

function readSetting(p: Record<string, unknown>): Omit<MachineParameter, 'targets'> | undefined {
  const { name: label, kind, value, default: initial, min, max, unit, choices } = p
  if (!name(label)) return
  if (kind === 'number') {
    if (!finite(value) || !finite(initial) || choices !== undefined) return
    const setting: Omit<MachineParameter, 'targets'> = { name: label, kind, value, default: initial }
    if (min !== undefined) {
      if (!finite(min) || value < min || initial < min) return
      setting.min = min
    }
    if (max !== undefined) {
      if (!finite(max) || value > max || initial > max) return
      setting.max = max
    }
    if (unit !== undefined) {
      if (typeof unit !== 'string') return
      setting.unit = unit
    }
    return setting
  }
  if (min !== undefined || max !== undefined || unit !== undefined) return
  if (kind === 'boolean' && typeof value === 'boolean' && typeof initial === 'boolean' && choices === undefined) {
    return { name: label, kind, value, default: initial }
  }
  if (typeof value !== 'string' || typeof initial !== 'string') return
  if (kind === 'text' && choices === undefined) return { name: label, kind, value, default: initial }
  if ((kind === 'enum' || kind === 'product') && Array.isArray(choices) && choices.every(name) &&
      new Set(choices).size === choices.length && choices.includes(value) && choices.includes(initial)) {
    return { name: label, kind, value, default: initial, choices: [...choices] }
  }
}

/** A setting may control several fields, but a field may have only one setting. */
export function readMachineParameters(raw: unknown, at: string, errors: string[], ports: readonly MachinePort[]): MachineParameter[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    errors.push(`${at} must be an array`)
    return []
  }
  const parameters: MachineParameter[] = []
  const names = new Set<string>()
  const fields = new Set<string>()
  const physical = new Set(ports.filter(p => p.physical).map(p => p.name))
  for (const [i, item] of raw.entries()) {
    const path = `${at}[${i}]`
    const setting = record(item) && readSetting(item)
    if (!setting) {
      errors.push(`${path} needs a name and a value and default matching its type, limits and choices`)
      continue
    }
    const key = setting.name.trim().toUpperCase()
    if (names.has(key)) errors.push(`${path} repeats parameter "${setting.name}"`)
    names.add(key)
    if (!Array.isArray(item.targets) || !item.targets.length) {
      errors.push(`${path} needs at least one target`)
      continue
    }
    const targets: MachineParameterTarget[] = []
    for (const [j, field] of item.targets.entries()) {
      const where = `${path}.targets[${j}]`
      const t = readTarget(field, setting.kind === 'number')
      if (!t) {
        errors.push(`${where} has an invalid target or transform`)
        continue
      }
      const id = machineParameterTargetKey(t)
      if (fields.has(id)) errors.push(`${where} repeats a parameter target`)
      fields.add(id)
      if (t.kind === 'port' && !physical.has(t.port)) errors.push(`${where} needs a physical port named "${t.port}"`)
      if (t.kind !== 'plc' && [setting.value, setting.default, setting.min, setting.max].some(
        v => finite(v) && !Number.isFinite(v * (t.scale ?? 1) + (t.offset ?? 0)),
      )) errors.push(`${where} produces a non-finite value`)
      targets.push(t)
    }
    parameters.push({ ...setting, targets })
  }
  return parameters
}

/** A portable setting can address only equipment inside its own branch. */
export function machineParameterErrors(
  parameters: readonly MachineParameter[] | undefined, parts: readonly PartInstance[], root: string,
  ports: readonly MachinePort[] = [], byId: ReadonlyMap<string, PartInstance> = partsById(parts),
): string[] {
  const errors: string[] = []
  if (!parameters?.length) return errors
  if (!byId.has(root)) return [`Machine root "${root}" is missing.`]
  for (const p of parameters) for (const target of p.targets) {
    if (target.kind === 'plc') continue
    if (target.kind === 'port') {
      const port = ports.find(port => port.name === target.port)?.physical
      if (!port || !isAncestor(parts, root, port.anchor ?? root, byId)) {
        errors.push(`Parameter "${p.name}" needs physical port "${target.port}" on machine "${root}".`)
      }
      continue
    }
    const part = byId.get(target.part)
    if (!part || !isAncestor(parts, root, target.part, byId)) {
      errors.push(`Parameter "${p.name}" needs part "${target.part}" inside machine "${root}".`)
    } else if (target.kind === 'position' && target.part === root) {
      errors.push(`Parameter "${p.name}" cannot move the machine relative to itself.`)
    }
  }
  return errors
}

export function machineTargetErrors(table: Controller | undefined, parts: readonly PartInstance[]): string[] {
  if (!table?.programs.some(p => p.parameters?.length)) return []
  const byId = partsById(parts)
  return table.programs.flatMap(p => p.machineRoot && p.parameters
    ? machineParameterErrors(p.parameters, parts, p.machineRoot, p.ports, byId) : [])
}

/** An exported machine must retain the products it can make after a setting changes. */
export function machineProducts(table?: Controller): string[] {
  const ids = new Set<string>()
  for (const p of table?.programs ?? []) for (const setting of p.parameters ?? []) {
    if (setting.kind !== 'product') continue
    for (const id of setting.choices ?? [setting.default, setting.value]) if (typeof id === 'string') ids.add(id)
  }
  return [...ids]
}
