import type { Controller, ControllerProgram, MachineConnection, MachineParameter, MachinePort, PlcDevice } from '../controller'

/** The program stays scheduled on its PLC even when the equipment leaves. */
export function releaseBindings(device: PlcDevice, remove: (binding: string) => boolean): PlcDevice {
  if (!device.programs.some((p) => p.binding && remove(p.binding))) return device
  return {
    ...device,
    programs: device.programs.map((p) => {
      if (!p.binding || !remove(p.binding)) return p
      const { binding: _binding, ...program } = p
      return program
    }),
  }
}

/** A port follows its own equipment when a subtree gets fresh part ids. */
export function copiedPorts(ports: MachinePort[] | undefined, idOf: (id: string) => string | undefined) {
  if (!ports?.length) return {}
  const copies = structuredClone(ports)
  for (const port of copies) {
    const physical = port.physical
    if (!physical?.anchor) continue
    const id = idOf(physical.anchor)
    if (!id) throw new Error(`Missing anchor "${physical.anchor}" for port "${port.name}".`)
    physical.anchor = id
  }
  return { ports: copies }
}

export function copiedParameters(parameters: MachineParameter[] | undefined, idOf: (id: string) => string | undefined) {
  if (!parameters?.length) return {}
  const copies = structuredClone(parameters)
  for (const setting of copies) for (const target of setting.targets) {
    if (target.kind !== 'part' && target.kind !== 'position') continue
    const id = idOf(target.part)
    if (!id) throw new Error(`Missing part "${target.part}" for parameter "${setting.name}".`)
    target.part = id
  }
  return { parameters: copies }
}

/** When a part or port goes, a setting may still drive other equipment. */
export function withoutParameterTargets(
  program: ControllerProgram, parts: ReadonlySet<string> | undefined, ports: ReadonlySet<string> | undefined,
): ControllerProgram {
  if (!program.parameters?.length) return program
  const { parameters, ...rest } = program
  let changed = false
  const kept = parameters.flatMap(setting => {
    const targets = setting.targets.filter(t => {
      if (t.kind === 'port') return !ports?.has(t.port)
      return t.kind === 'plc' || !parts?.has(t.part)
    })
    if (targets.length === setting.targets.length) return [setting]
    changed = true
    return targets.length ? [{ ...setting, targets }] : []
  })
  return changed ? { ...rest, ...(kept.length ? { parameters: kept } : {}) } : program
}

export function withoutConnections(table: Controller, remove: (connection: MachineConnection) => boolean): Controller {
  if (!table.connections?.length) return table
  const { connections, links, ...rest } = table
  const ids = new Set(connections.filter(remove).map((c) => c.id))
  if (!ids.size) return table
  const kept = connections.filter((c) => !ids.has(c.id))
  const wires = links?.filter((l) => !l.connection || !ids.has(l.connection))
  return { ...rest, ...(kept.length ? { connections: kept } : {}), ...(wires?.length ? { links: wires } : {}) }
}

export function withoutMachineParts(table: Controller, removed: ReadonlySet<string>): Controller {
  const gone = new Set<string>()
  const lost = new Map<string, Set<string>>()
  const programs = table.programs.flatMap((p) => {
    if (!p.machineRoot) return [p]
    if (removed.has(p.machineRoot)) {
      gone.add(p.name.toUpperCase())
      return []
    }
    if (!p.ports?.some((port) => port.physical?.anchor && removed.has(port.physical.anchor))) {
      return [withoutParameterTargets(p, removed, undefined)]
    }
    const { ports, ...rest } = p
    const kept = ports.filter((port) => !port.physical?.anchor || !removed.has(port.physical.anchor))
    lost.set(p.machineRoot, new Set(ports.filter((port) => !kept.includes(port)).map((port) => port.name)))
    return [withoutParameterTargets({ ...rest, ...(kept.length ? { ports: kept } : {}) }, removed, lost.get(p.machineRoot))]
  })
  if (!gone.size && !lost.size) return programs.every((p, i) => p === table.programs[i]) ? table : { ...table, programs }
  const { links, ...rest } = withoutConnections(table, (c) => [c.a, c.b].some((end) => removed.has(end.root) || lost.get(end.root)?.has(end.port)))
  const removedTag = (tag: string) => tag.includes('.') && gone.has(tag.split('.')[0]!.toUpperCase())
  const kept = links?.filter((l) => !removedTag(l.from) && !removedTag(l.to))
  const devices = table.devices?.map((d) => releaseBindings(d, (name) => gone.has(name.toUpperCase())))
  const projected = new Set(table.programs.filter((p) => gone.has(p.name.toUpperCase()) &&
    table.devices?.some((d) => d.name === p.machinePlc)).map((p) => p.task?.toUpperCase()))
  const tasks = table.tasks.filter((t) => !projected.has(t.name.toUpperCase()) ||
    programs.some((p) => p.task?.toUpperCase() === t.name.toUpperCase()))
  return { ...rest, tasks, programs, ...(devices ? { devices } : {}), ...(kept?.length ? { links: kept } : {}) }
}
