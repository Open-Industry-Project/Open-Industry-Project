import type { Controller, ControllerProgram, ControllerTask, MachineEndpoint } from '../../core/controller'
import { controllerOf, controllerTag, splitControllerTag } from '../../core/io/controllerTag'
import { copiedParameters, copiedPorts, releaseBindings } from '../../core/scene/machineReferences'
import { freshMachinePlc, reservedMachineNames, unusedMachineName } from './machineName'

export type AttachedInstance = ControllerProgram & { machineRoot: string }
export type MachineSchedule = Omit<Controller, 'programs'> & { programs: AttachedInstance[] }

/** The schedule, physical connections and signal links internal to one selection. */
export function machineSchedule(table: Controller, programs: AttachedInstance[]): MachineSchedule {
  const names = new Set(programs.map((p) => p.name.toUpperCase()))
  const roots = new Set(programs.map((p) => p.machineRoot))
  const tasks = new Set(programs.map((p) => p.task?.toUpperCase()))
  const connections = table.connections?.filter((c) => roots.has(c.a.root) && roots.has(c.b.root))
  const ids = new Set(connections?.map((c) => c.id))
  const selected = new Set(programs.map((p) => p.machinePlc))
  const devices = table.devices?.filter((d) => selected.has(d.name))
    .map((d) => releaseBindings(d, (binding) => !names.has(binding.toUpperCase())))
  const privateNames = new Set(devices?.map((d) => d.name.toUpperCase()))
  const owns = (tag: string) => {
    const plc = controllerOf(tag)
    return plc ? privateNames.has(plc.toUpperCase()) : tag.includes('.') && names.has(tag.split('.')[0]!.toUpperCase())
  }
  const links = table.links?.filter((l) => owns(l.from) && owns(l.to) && (!l.connection || ids.has(l.connection)))
  return {
    programs,
    tasks: table.tasks.filter((t) => tasks.has(t.name.toUpperCase())),
    ...(connections?.length ? { connections } : {}),
    ...(links?.length ? { links } : {}),
    ...(devices?.length ? { devices } : {}),
  }
}

/** A new PLC gets its own task so changing the period will not retime the original. */
export function copyTask(tasks: ControllerTask[], task: ControllerTask, name: string): string {
  const next = unusedMachineName(name + '_Task', tasks.map((t) => t.name))
  tasks.push({ ...task, name: next })
  return next
}

/** Keep controllers shared within the copy, but never attach to a destination PLC implicitly.
 *  Existing projects keep implicit project ownership. An old machine file gets a new PLC. */
export function placeMachineSchedule(
  into: Controller, schedule: MachineSchedule, tags: string[], idOf: (id: string) => string,
  mode: 'duplicate' | 'import', reserved: readonly string[] = [],
) {
  const table: Controller = { ...into, programs: [...into.programs], tasks: [...into.tasks] }
  const taken = reservedMachineNames(into, tags)
  const endpoints = into.links?.flatMap(({ from, to }) => [from, to]) ?? []
  const elsewhere = [...reserved, ...[...tags, ...endpoints].flatMap((tag) => controllerOf(tag) ?? [])]
  const names = new Map<string, string>()
  const controllers = new Map<string, string>()
  const taskNames = new Map<string, string>()
  const byTask = new Map(schedule.tasks.map((t) => [t.name.toUpperCase(), t]))
  for (const p of schedule.programs) {
    const name = unusedMachineName(p.name, taken)
    taken.push(name)
    names.set(p.name.toUpperCase(), name)
    let machinePlc = p.machinePlc
    if (machinePlc || (mode === 'import' && machinePlc === undefined)) {
      const key = machinePlc?.toUpperCase() ?? '.' + name
      const base = !machinePlc || machinePlc === p.name ? name : machinePlc
      machinePlc = controllers.get(key) ?? freshMachinePlc(table, base, elsewhere)
      controllers.set(key, machinePlc)
    }
    const program = {
      ...p, name, machineRoot: idOf(p.machineRoot), ...copiedPorts(p.ports, idOf), ...copiedParameters(p.parameters, idOf),
      ...(machinePlc !== undefined ? { machinePlc } : {}),
    }
    if (p.task && (machinePlc || mode === 'import')) {
      const task = byTask.get(p.task.toUpperCase())
      if (!task) throw new Error(`Missing task "${p.task}" for ${p.name}.`)
      const key = (machinePlc ?? '') + '.' + task.name
      program.task = taskNames.get(key) ?? copyTask(table.tasks, task, name)
      taskNames.set(key, program.task)
    }
    table.programs.push(program)
  }
  // Local I/O and PROGRAM names never cross the PLC boundary. Only its public bindings move.
  if (schedule.devices?.length) {
    const copies = structuredClone(schedule.devices)
    for (const d of copies) {
      d.name = controllers.get(d.name.toUpperCase())!
      for (const p of d.programs) if (p.binding) p.binding = names.get(p.binding.toUpperCase())!
    }
    table.devices = [...(table.devices ?? []), ...copies]
  }
  const connections = [...(table.connections ?? [])]
  const ids = new Set(connections.map((c) => c.id.trim().toUpperCase()))
  const newIds = new Map<string, string>()
  const endpoint = (e: MachineEndpoint) => ({ ...e, root: idOf(e.root) })
  let n = 1
  for (const c of schedule.connections ?? []) {
    while (ids.has('JOIN-' + n)) n++
    const id = 'join-' + n++
    newIds.set(c.id, id)
    connections.push({ ...c, id, a: endpoint(c.a), b: endpoint(c.b) })
  }
  const mapped = (tag: string) => {
    const { controller, local } = splitControllerTag(tag)
    if (controller) {
      const plc = controllers.get(controller.toUpperCase())
      if (!plc) throw new Error(`Unknown machine PLC "${controller}".`)
      return controllerTag(plc, local)
    }
    const dot = tag.indexOf('.')
    const name = names.get(tag.slice(0, dot).toUpperCase())
    if (dot < 0 || !name) throw new Error(`Unknown machine signal "${tag}".`)
    return name + tag.slice(dot)
  }
  if (connections.length) table.connections = connections
  if (schedule.links?.length) table.links = [...(table.links ?? []), ...schedule.links.map((l) => ({
    ...l, from: mapped(l.from), to: mapped(l.to),
    ...(l.connection ? { connection: newIds.get(l.connection)! } : {}),
  }))]
  return { table, names, mapped }
}
