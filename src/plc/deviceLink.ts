import type { Controller, ControllerLink, PlcDevice } from '../core/controller'
import { controllerTag, splitControllerTag } from '../core/io/controllerTag'
import { forEachWatchValue } from '../core/watchTable'
import { compile } from './compile'
import type { CompiledProgram, TagValue, WatchPlan } from './types'

/** The part bus knows bound instances by their machine name. Everything else
 * belongs to the PLC named before ::, including the controller's globals. */
export interface DeviceNames {
  name: string
  bindings: { local: string; publicName: string }[]
}

export function deviceNames(device: PlcDevice): DeviceNames {
  return {
    name: device.name,
    bindings: device.programs.flatMap(p => p.binding ? [{ local: p.name, publicName: p.binding }] : []),
  }
}

export function publicDeviceTag(names: DeviceNames, tag: string): string {
  const dot = tag.indexOf('.')
  if (dot > 0) {
    const instance = tag.slice(0, dot)
    const bound = names.bindings.find(b => b.local === instance)
    if (bound) return bound.publicName + tag.slice(dot)
  }
  return controllerTag(names.name, tag)
}

/** Include device-local links under the names that the line uses for wiring. */
export function allLinks(table: Controller): ControllerLink[] {
  const links = [...(table.links ?? [])]
  for (const device of table.devices ?? []) {
    const names = deviceNames(device)
    for (const { from, to } of device.links ?? []) {
      links.push({ from: publicDeviceTag(names, from), to: publicDeviceTag(names, to) })
    }
  }
  return links
}

/** Translate names at the edge of one compiled program. ST, task scheduling
 * and memory keep the device's own identifiers, even on two identical PLCs. */
export function deviceProgram(source: string | CompiledProgram, names: DeviceNames): CompiledProgram {
  const program = typeof source === 'string' ? compile(source) : source
  const key = (tag: string) => publicDeviceTag(names, tag)
  const instances = new Map(names.bindings.map(b => [b.publicName.toUpperCase(), b.local]))
  const local = (tag: string) => {
    const { controller, local } = splitControllerTag(tag)
    if (controller) return controller.toUpperCase() === names.name.toUpperCase() ? local : ''
    const dot = tag.indexOf('.')
    const bound = dot > 0 && instances.get(tag.slice(0, dot).toUpperCase())
    return bound ? bound + tag.slice(dot) : ''
  }
  function rename<T extends TagValue>(values: Readonly<Record<string, T>>) {
    const out: Record<string, T> = Object.create(null)
    forEachWatchValue(values, (k, v) => { out[key(k)] = v })
    return out
  }
  let plan: WatchPlan | null | undefined
  return {
    tasks: program.tasks,
    compactStorage: program.compactStorage,
    inputs: program.inputs.map(key),
    outputs: program.outputs.map(key),
    bindable: program.bindable.map(key),
    arrayPorts: program.arrayPorts?.map(p => ({ ...p, name: key(p.name), alias: undefined })),
    unwirable: program.unwirable && rename(program.unwirable),
    sharedWatchKeys: program.sharedWatchKeys && (() => program.sharedWatchKeys!().map(key)),
    instanceDeclares: program.instanceDeclares && (name => program.instanceDeclares!(local(name))),
    get watch() { return rename(program.watch) },
    get memory() { return rename(program.memory) },
    get memoryTypes() { return rename(program.memoryTypes) },
    get deepMemory() { return rename(program.deepMemory) },
    setInput: (name, value) => program.setInput(local(name), value),
    get: name => program.get(local(name)),
    port: name => program.port(local(name)),
    varInfo: name => program.varInfo(local(name)),
    heldPinInfo: program.heldPinInfo && (name => program.heldPinInfo!(local(name))),
    writeOnce: program.writeOnce && ((name, value) => program.writeOnce!(local(name), value)),
    declaredTypes: program.declaredTypes && (() => rename(program.declaredTypes!())),
    place: program.place && (name => program.place!(local(name))),
    scan: dt => program.scan(dt),
    scanTask: (index, dt, release) => program.scanTask(index, dt, release),
    taskRan: index => program.taskRan?.(index) ?? true,
    restart: program.restart && (() => program.restart!()),
    poke: (name, value) => program.poke?.(local(name), value) ?? false,
    hold(forces) {
      const held = program.hold?.(Object.fromEntries(Object.entries(forces).map(([k, v]) => [local(k), v])))
      return new Set(Array.from(held ?? [], key))
    },
    applyHeld: () => program.applyHeld?.(),
    watchPlan() {
      if (plan !== undefined) return plan
      const p = program.watchPlan?.()
      if (!p) return plan = null
      const layout = p.layout
      return plan = { ...p, layout: {
        ...layout, keys: layout.keys.map(key),
        ranges: layout.ranges?.map(r => ({ ...r, key: key(r.key) })),
      } }
    },
  }
}
