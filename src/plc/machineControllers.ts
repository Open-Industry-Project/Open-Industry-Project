// The editor checks one tag namespace. At attach, each machine PLC compiles only its
// programs and owns a scheduler and memory image. Only links crossing PLCs leave that image.
import type { Controller, ControllerLink, ControllerProgram } from '../core/controller'
import { controllerOf } from '../core/io/controllerTag'
import type { PartInstance } from '../core/types'
import { forEachWatchValue } from '../core/watchTable'
import { runnableSource, type ControllerRun } from './controller'
import { localTable } from './deviceInterface'
import { allLinks, deviceNames, deviceProgram, type DeviceNames } from './deviceLink'
import { LocalPlcLink, NO_WIRED_BINDINGS, type WiredBindings } from './link/plcLink'
import { assertMachineAssembly } from './machineInterfaces'
import { machineParameterInputs } from './machineParameters'
import { machineSource } from './machineProgram'
import type { TagValue } from './types'
import { wiredBindings } from './wiring'

export { allLinks }

export interface MachineRun {
  controller: string | null
  machinePlc?: string
  device?: DeviceNames
  projectAliases?: boolean
  periodSec?: number
  instances: string[]
  source: string
  wired: WiredBindings
  network?: (ControllerLink & { delayMs?: number })[]
}

/** Qualified instance names already distinguish machine I/O on the parts bus.
 * The internal name cannot collide with a user-configured external PLC. */
export function machineControllerId(name: string | null) {
  return name === null ? null : '$machine/' + name
}

export function distributed(table?: Controller | null): boolean {
  return !!(table?.devices?.length || table?.programs.some(p => p.machinePlc))
}

export function machineBindings(table: Controller, wired: WiredBindings) {
  const owners = new Map(table.programs.filter(p => p.machinePlc).map(p => [p.name, p.machinePlc!]))
  const devices = new Set(table.devices?.map(d => d.name))
  const owner = (tag: string) => {
    const device = controllerOf(tag)
    if (device && devices.has(device)) return device
    const dot = tag.indexOf('.')
    return dot < 0 ? null : owners.get(tag.slice(0, dot)) ?? null
  }
  const bindings = new Map<string | null, WiredBindings>([[null, { inputs: [], outputs: [] }]])
  for (const name of owners.values()) bindings.set(name, { inputs: [], outputs: [] })
  for (const name of devices) bindings.set(name, { inputs: [], outputs: [] })
  for (const dir of ['inputs', 'outputs'] as const) {
    for (const tag of wired[dir]) bindings.get(owner(tag))![dir].push(tag)
  }
  for (const [tag, value] of Object.entries(wired.parameters ?? {})) {
    const own = bindings.get(owner(tag))!
    own.parameters ??= {}
    own.parameters[tag] = value
  }
  const crossing: ControllerLink[] = []
  for (const link of wired.links ?? []) {
    const source = owner(link.from)
    const target = owner(link.to)
    if (source !== target) {
      crossing.push(link)
      // Scalar I/O is already in the declared image. Only selected array
      // cells go on the wire, even when neither machine has a wired part.
      if (link.from.includes('[')) (bindings.get(source)!.network ??= { inputs: [], outputs: [] }).outputs.push(link.from)
      if (link.to.includes('[')) (bindings.get(target)!.network ??= { inputs: [], outputs: [] }).inputs.push(link.to)
    } else (bindings.get(target)!.links ??= []).push({ from: link.from, to: link.to })
  }
  return { bindings, crossing }
}

/** Keep the project and each device as separate compilations. Only a legacy
 * machine without its own document takes program definitions from the project. */
export function machineRuns(run: ControllerRun, table: Controller): MachineRun[] {
  const programs = run.table!.programs
  const groups = new Map<string | null, ControllerProgram[]>([[null, []]])
  const projectAliases = !programs.some(p => p.machinePlc)
  for (const p of programs) {
    // The editor keeps an instance for top-level code even in an empty project.
    if (!p.machinePlc && !p.type && !run.source.trim()) continue
    const name = p.machinePlc ?? null
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name)!.push(p)
  }
  const devices = new Map(table.devices?.map(d => [d.name, d]))
  for (const name of devices.keys()) if (!groups.has(name)) groups.set(name, [])
  const { bindings, crossing } = machineBindings(table, { inputs: [], outputs: [], links: allLinks(table) })
  const delays = new Map(table.connections?.map(c => [c.id, c.delayMs]))
  const network = crossing.map(link => {
    const delayMs = link.connection && delays.get(link.connection)
    return delayMs ? { ...link, delayMs } : link
  })
  const library = new Map<string, string>()
  return Array.from(groups, ([name, instances]) => {
    const base = {
      controller: machineControllerId(name),
      ...(name !== null ? { machinePlc: name } : { network }),
      ...(name === null && projectAliases && { projectAliases: true }),
      instances: instances.map(p => p.name),
      wired: bindings.get(name)!,
    }
    const device = name !== null && devices.get(name)
    if (device) {
      try {
        const source = runnableSource(device.source, localTable(device))
        return { ...base, source, device: deviceNames(device), periodSec: device.scanMs / 1000 }
      } catch (error) {
        throw new Error(`${device.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }
    const assigned = new Set(instances.map(p => p.task?.toUpperCase()))
    const tasks = run.table!.tasks.filter(t => assigned.has(t.name.toUpperCase()))
    const own = { tasks, programs: instances }
    let source = run.source
    if (name !== null) {
      const types = [...new Set(instances.map(p => p.type!))].sort()
      const key = types.join(',')
      let text = library.get(key)
      if (text === undefined) {
        text = machineSource(run.source, types)
        library.set(key, text)
      }
      source = text
    }
    return {
      ...base,
      // An empty project PLC has no program to schedule. Its host still carries the line's links.
      source: instances.length ? runnableSource(source, own) : '',
    }
  })
}

/** Validate the line against actual device declarations, including private
 * variables used for part wiring. There is no shared program or memory. */
export function lineSurface(links: readonly LocalPlcLink[]) {
  const owners = new Map<string, LocalPlcLink>()
  for (const link of links) {
    for (const tag of [...link.inputs, ...link.outputs, ...link.bindable]) {
      if (owners.has(tag) && owners.get(tag) !== link) throw new Error(`More than one PLC declares "${tag}".`)
      owners.set(tag, link)
    }
  }
  return {
    inputs: links.flatMap(l => l.inputs),
    outputs: links.flatMap(l => l.outputs),
    bindable: links.flatMap(l => l.bindable),
    arrayPorts: links.flatMap(l => l.arrayPorts ?? []),
    aliases: links[0]?.aliases,
    varInfo: (name: string) => owners.get(name)?.varInfo(name),
    declaredKind: (name: string) => owners.get(name)?.declaredKind(name),
    get watch() {
      const result: Record<string, TagValue> = {}
      for (const link of links) forEachWatchValue(link.watch, (k, v) => { result[k] = v })
      return result
    },
  }
}

export function bindMachines(main: ControllerRun, table: Controller, parts: readonly PartInstance[], kept?: Map<string, LocalPlcLink>) {
  const runs = machineRuns(main, table)
  const declared = runs.map(run => {
    const key = kept ? JSON.stringify(['machine', run.controller, run.source, run.device, run.projectAliases]) : ''
    const link = kept?.get(key)?.restarted(NO_WIRED_BINDINGS) ??
      new LocalPlcLink(run.device ? deviceProgram(run.source, run.device) : run.source, undefined, !run.projectAliases)
    kept?.set(key, link)
    return link
  })
  const surface = lineSurface(declared)
  assertMachineAssembly(parts, table, surface)
  const links = allLinks(table)
  const wired = wiredBindings(parts, surface, links, machineParameterInputs(table))
  const { bindings } = machineBindings(table, wired)
  const bound = runs.map((run, i) => {
    run.wired = bindings.get(run.machinePlc ?? null)!
    return declared[i]!.withBindings(run.wired)
  })
  return { runs, declared, bound, surface, wired, links }
}
