import type { Controller, ControllerProgram, ControllerTask, PlcDevice } from '../../core/controller'
import { defineMessages, t } from '../../core/i18n'
import { releaseBindings } from '../../core/scene/machineReferences'
import { defaultController } from '../../plc/controller'
import { machineSource, mergeMachineSource } from '../../plc/machineProgram'
import type { EditorState } from '../store/store'
import { freshMachinePlc, unusedMachineName } from './machineName'
import type { MachineSchedule } from './machineCopies'

const M = defineMessages('machineDevices', {
  scheduled: 'Choose an unassigned program on a periodic task of {device}.',
  missing: 'No PLC named "{device}".',
})

export function deviceProgramSource(s: Pick<EditorState, 'controller' | 'stProgram'>, p: ControllerProgram): string {
  return s.controller?.devices?.find((d) => d.name === p.machinePlc)?.source ?? s.stProgram
}

/** Only scheduled PROGRAMs can become public machine interfaces. */
export function availableDevicePrograms(table: Controller) {
  return (table.devices ?? []).flatMap((d) => d.programs.flatMap((p) => {
    if (!p.type || p.binding || !p.task || !d.tasks.some((t) => t.name.toUpperCase() === p.task!.toUpperCase())) return []
    return [{ device: d.name, local: p.name, type: p.type, source: d.source }]
  }))
}

export function deviceFor(source: string, plc: string, alias: string, type: string, scanMs: number): PlcDevice {
  const { tasks, programs } = defaultController(source, scanMs)
  const name = unusedMachineName('Main', programs.filter((p) => p.type !== type).map((p) => p.name))
  return {
    name: plc, scanMs, source, tasks,
    programs: programs.map((p) => p.type === type ? { ...p, name, binding: alias } : p),
  }
}

export function bindLocal(d: PlcDevice, local: string, alias: string) {
  const p = d.programs.find((p) => p.name === local)
  const task = d.tasks.find((t) => t.name.toUpperCase() === p?.task?.toUpperCase())
  if (!p?.type || p.binding || !task) throw new Error(t(M.scheduled, { device: d.name }))
  const programs = d.programs.map((q) => p === q ? { ...q, binding: alias } : q)
  return { device: { ...d, programs }, type: p.type, task }
}

export function withDevice(table: Controller, device: PlcDevice): Controller {
  const devices = [...(table.devices ?? [])]
  const index = devices.findIndex((d) => d.name === device.name)
  if (index < 0) devices.push(device)
  else devices[index] = device
  return { ...table, devices }
}

/** Convert one legacy ownership group. Names inside this PLC are local. */
export function legacyDevice(table: Controller, source: string, name: string): PlcDevice {
  const selected = table.programs.filter((p) => p.machinePlc === name)
  const assigned = new Set(selected.map((p) => p.task?.toUpperCase()))
  const selectedTasks = table.tasks.filter((t) => assigned.has(t.name.toUpperCase()))
  if (!selected.length || !selectedTasks.length || assigned.size !== selectedTasks.length ||
      selected.some((p) => !p.task || !p.type)) throw new Error(t(M.scheduled, { device: name }))
  const tasks = selectedTasks.map((task, i) => ({
    ...task, name: i === 0 ? 'MainTask' : 'Task_' + (i + 1),
  }))
  const taskNames = new Map(selectedTasks.map((t, i) => [t.name.toUpperCase(), tasks[i]!.name]))
  const programs = selected.map((p, i) => ({
    name: i === 0 ? 'Main' : 'Main_' + (i + 1), binding: p.name, type: p.type, task: taskNames.get(p.task!.toUpperCase()),
  }))
  return { name, scanMs: tasks[0]!.intervalMs, tasks, programs, source: machineSource(source, selected.map((p) => p.type!)) }
}

/** Project code remains local to the line. An old archive carries the portable
 * definitions in its top-level text, so split them once when it is imported. */
export function importedSchedule(schedule: MachineSchedule, source: string) {
  if (!source.trim()) return { schedule, source: '' }
  const local = new Set(schedule.devices?.map((d) => d.name))
  const global = schedule.programs.filter((p) => !p.machinePlc || !local.has(p.machinePlc))
  mergeMachineSource('', source, global.map((p) => p.type!))
  const result: MachineSchedule = { ...schedule, programs: [...schedule.programs] }
  for (let i = 0; i < result.programs.length; i++) {
    const p = result.programs[i]!
    if (p.machinePlc === undefined) result.programs[i] = { ...p, machinePlc: freshMachinePlc(result, p.name) }
  }
  const toConvert = new Set(result.programs.flatMap((p) => p.machinePlc && !local.has(p.machinePlc) ? [p.machinePlc] : []))
  if (toConvert.size) result.devices = [...(result.devices ?? []), ...[...toConvert].map((name) => legacyDevice(result, source, name))]
  const line = global.filter((p) => p.machinePlc === null)
  return { schedule: result, source: line.length ? machineSource(source, line.map((p) => p.type!)) : '' }
}

/** Explicitly sharing a PLC copies the chosen program and its dependencies into
 * that PLC's namespace. A collision or private dependency must fail atomically. */
export function moveBinding(
  table: Controller, source: string, p: ControllerProgram & { type: string },
  plc: string | null, task: ControllerTask, local?: string,
) {
  const from = table.devices?.find((d) => d.name === p.machinePlc)
  if (from) table = withDevice(table, releaseBindings(from, (name) => name === p.name))
  const original = from?.source ?? source
  if (plc === null) {
    if (from) source = mergeMachineSource(source, machineSource(original, p.type), p.type)
    return { table, source, type: p.type, task }
  }
  let target = table.devices?.find((d) => d.name === plc)
  if (local !== undefined) {
    if (!target) throw new Error(t(M.missing, { device: plc }))
    const bound = bindLocal(target, local, p.name)
    return { table: withDevice(table, bound.device), source, type: bound.type, task: bound.task }
  }
  if (!target && table.programs.some((q) => q.machinePlc === plc)) target = legacyDevice(table, source, plc)
  if (!target && from) {
    const copy = releaseBindings(structuredClone(from), (name) => name !== p.name)
    return { table: withDevice(table, { ...copy, name: plc }), source, type: p.type, task }
  }
  const code = machineSource(original, p.type)
  const existing = target?.programs ?? []
  const tasks = target?.tasks ?? []
  const taskName = unusedMachineName('MainTask', tasks.map((t) => t.name))
  const program = { name: unusedMachineName('Main', existing.map((q) => q.name)), binding: p.name, type: p.type, task: taskName }
  const device: PlcDevice = {
    ...target, name: plc, source: target ? mergeMachineSource(target.source, code, p.type) : code,
    scanMs: target?.scanMs ?? task.intervalMs,
    tasks: [...tasks, { ...task, name: taskName }], programs: [...existing, program],
  }
  return { table: withDevice(table, device), source, type: p.type, task }
}
