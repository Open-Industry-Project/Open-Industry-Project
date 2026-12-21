// A scene's controller: the tasks its PLC program runs on, and which program runs in which task.
//
// Why this is data and not text: IEC spells this layer as a CONFIGURATION inside the source, and the
// engine reads that spelling (src/plc). But tools that edit a controller hold its tasks and program
// assignments as objects (a task tree, a list of organization blocks, a task configuration), and so
// does this one. An organizer that adds a task, retimes it or moves a program into it edits this table,
// never a span of text. The PROGRAM POUs stay in the scene's one ST document; the table sits beside it,
// as the scan time does, and travels with it through every format (project, folder, scene file, collab room).
//
// The model is IEC 61131-3's software model: tasks with a period and a priority, running instances of program
// types. The IEC front end turns a table into a CONFIGURATION (plc/controller.ts).
//
// This checks structure only: identifiers, whole positive periods, priorities, so a
// document carrying a malformed table is refused with the reason. Whether the tasks and program
// types a table names exist is the ST checker's business: the program types live in source that is
// often mid-edit, and a table naming one still being typed has to load.

import { isControllerName } from './io/controllerTag'
import { MACHINE_ENDPOINT, MACHINE_VARIABLE, MAX_MACHINE_DELAY_MS } from './machinePlc'
import { readMachineParameters, type MachineParameter } from './scene/machineParameters'
import type { MachineConnection, MachineEndpoint, MachinePhysicalPort, MachinePort } from './scene/machinePorts'

export type { MachineConnection, MachineEndpoint, MachinePhysicalPort, MachinePort } from './scene/machinePorts'
export type { MachineParameter, MachineParameterTarget, MachineParameterValue } from './scene/machineParameters'

/** A periodic task. */
export interface ControllerTask {
  /** an identifier, unique among the tasks (case-insensitive, like every IEC name) */
  name: string
  /** how often the task runs, in whole milliseconds of simulated time */
  intervalMs: number
  /** IEC's convention: 0 is the highest; tasks due together run in this order */
  priority: number
  /**
   * The controller that runs it, and the program instances on it (SceneJSON.plcs, core/scene/scenePlcs.ts); absent
   * means the default one. Each controller the simulator runs compiles the same program with only its own tasks and
   * instances, so it runs them on memory and I/O of its own, and its I/O is the parts' tags that name it
   * (`Cell2::%IX0.0`). IEC calls a controller a resource, and a resource owns its tasks.
   */
  plc?: string
}

/** One running instance of a PROGRAM type, or the one that runs the code outside every PROGRAM. */
export interface ControllerProgram {
  /** the instance name; a PROGRAM's variables are addressed `name.Variable` on scene tags and in the watch table */
  name: string
  /** On a device, the public name used by its machine's ports and equipment wiring. */
  binding?: string
  /** Scene subtree that owns this instance. Its parts carry the actual, qualified I/O names. */
  machineRoot?: string
  /** Virtual PLC running the machine. Null explicitly selects the project PLC.
   * Older projects without this field stay on the project PLC. */
  machinePlc?: string | null
  /** Interfaces of this placement, with anchors in its own subtree. */
  ports?: MachinePort[]
  /** Settings exposed by the machine author and their values on this placement. */
  parameters?: MachineParameter[]
  /**
   * the PROGRAM POU it runs, declared in the scene's ST program. Absent for the instance that runs the code
   * outside every PROGRAM: that code's variables are the controller's own tags, and keep their bare names
   * whichever task runs it, which is why a program that gains a PROGRAM beside it renames nothing.
   */
  type?: string
  /** the task that runs it; absent means it runs once per physics step, after the periodic tasks */
  task?: string
  /**
   * The controller that runs an instance on no task (ControllerTask.plc); absent means the default one. An instance on
   * a task runs on that task's controller, so it names none. The instance that runs the code outside every PROGRAM is
   * the default controller's.
   */
  plc?: string
}

/** Declared PLC ports use the same spelling on either side of a controller boundary. */
export interface ControllerLink {
  from: string
  to: string
  /** The machine connection that installed this link. Hand-wired links have none. */
  connection?: string
}

/** An independently editable built-in PLC. Its identifiers are local to this document. */
export interface PlcDevice {
  name: string
  source: string
  scanMs: number
  tasks: ControllerTask[]
  programs: ControllerProgram[]
  links?: ControllerLink[]
}

export interface Controller {
  devices?: PlcDevice[]
  tasks: ControllerTask[]
  /** in the order they run when their tasks come due together at one priority */
  programs: ControllerProgram[]
  links?: ControllerLink[]
  connections?: MachineConnection[]
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
const IDENT_RULE = 'an identifier (letters, digits and _, not starting with a digit)'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isWhole = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min
const nonblank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const triple = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2])

function uniqueName(name: unknown, seen: Set<string>, at: string, errors: string[]): name is string {
  if (!nonblank(name)) errors.push(`${at} must be a nonempty name`)
  else if (seen.has(name.trim().toUpperCase())) errors.push(`${at} repeats "${name}"`)
  else {
    seen.add(name.trim().toUpperCase())
    return true
  }
  return false
}

function readPhysical(raw: unknown, at: string, errors: string[]): MachinePhysicalPort | undefined {
  if (raw === undefined) return
  if (!isObject(raw)) {
    errors.push(`${at} must be an object`)
    return
  }
  const before = errors.length
  if (raw.anchor !== undefined && !nonblank(raw.anchor)) errors.push(`${at}.anchor must be a part id`)
  if (!triple(raw.position)) errors.push(`${at}.position must contain three finite coordinates in metres`)
  if (!triple(raw.rotation)) errors.push(`${at}.rotation must contain three finite angles in radians`)
  if (raw.direction !== 'in' && raw.direction !== 'out' && raw.direction !== 'both') errors.push(`${at}.direction must be in, out or both`)
  if (!nonblank(raw.kind)) errors.push(`${at}.kind must name a connection type`)
  if (raw.width !== undefined && (typeof raw.width !== 'number' || !Number.isFinite(raw.width) || raw.width <= 0)) {
    errors.push(`${at}.width must be a positive number in metres`)
  }
  const products: string[] = []
  if (raw.products !== undefined) {
    if (!Array.isArray(raw.products)) errors.push(`${at}.products must be an array`)
    else {
      const names = new Set<string>()
      raw.products.forEach((id, i) => {
        if (uniqueName(id, names, `${at}.products[${i}]`, errors)) products.push(id)
      })
    }
  }
  if (errors.length !== before) return
  return {
    ...(raw.anchor !== undefined ? { anchor: raw.anchor as string } : {}),
    position: [...raw.position as MachinePhysicalPort['position']],
    rotation: [...raw.rotation as MachinePhysicalPort['rotation']],
    direction: raw.direction as MachinePhysicalPort['direction'],
    kind: raw.kind as string,
    ...(raw.width !== undefined ? { width: raw.width as number } : {}),
    ...(products.length ? { products } : {}),
  }
}

function readPorts(raw: unknown, at: string, errors: string[]): MachinePort[] {
  const ports: MachinePort[] = []
  if (raw === undefined) return ports
  if (!Array.isArray(raw)) {
    errors.push(`${at} must be an array`)
    return ports
  }
  const names = new Set<string>()
  raw.forEach((p: unknown, i) => {
    const w = `${at}[${i}]`
    if (!isObject(p)) {
      errors.push(`${w} must be an object`)
      return
    }
    const before = errors.length
    uniqueName(p.name, names, `${w}.name`, errors)
    const physical = readPhysical(p.physical, `${w}.physical`, errors)
    if (p.protocol !== undefined && !nonblank(p.protocol)) errors.push(`${w}.protocol must name a protocol`)
    const signals: NonNullable<MachinePort['signals']> = []
    if (p.signals !== undefined && !Array.isArray(p.signals)) errors.push(`${w}.signals must be an array`)
    const signalNames = new Set<string>()
    ;(Array.isArray(p.signals) ? p.signals : []).forEach((s: unknown, j: number) => {
      const field = `${w}.signals[${j}]`
      if (!isObject(s)) errors.push(`${field} must be an object`)
      else if (uniqueName(s.name, signalNames, `${field}.name`, errors)) {
        if (typeof s.variable !== 'string' || !MACHINE_VARIABLE.test(s.variable)) errors.push(`${field}.variable must name a variable or an array element`)
        else if (s.peer !== undefined && !nonblank(s.peer)) errors.push(`${field}.peer must name a signal`)
        else signals.push({ name: s.name, variable: s.variable, ...(s.peer !== undefined ? { peer: s.peer } : {}) })
      }
    })
    if (errors.length !== before) return
    if (!physical && !signals.length) errors.push(`${w} needs a physical port or at least one signal`)
    else ports.push({
      name: p.name as string,
      ...(physical ? { physical } : {}),
      ...(p.protocol !== undefined ? { protocol: p.protocol as string } : {}),
      ...(signals.length ? { signals } : {}),
    })
  })
  return ports
}

function readEndpoint(raw: unknown, at: string, errors: string[]): MachineEndpoint | undefined {
  if (isObject(raw) && nonblank(raw.root) && nonblank(raw.port)) return { root: raw.root, port: raw.port }
  errors.push(`${at} must name a machine root and port`)
}

function readConnections(raw: unknown, at: string, errors: string[]): MachineConnection[] {
  const connections: MachineConnection[] = []
  if (raw === undefined) return connections
  if (!Array.isArray(raw)) {
    errors.push(`${at} must be an array`)
    return connections
  }
  const ids = new Set<string>()
  raw.forEach((c: unknown, i) => {
    const w = `${at}[${i}]`
    if (!isObject(c)) {
      errors.push(`${w} must be an object`)
      return
    }
    if (!uniqueName(c.id, ids, `${w}.id`, errors)) return
    const a = readEndpoint(c.a, `${w}.a`, errors)
    const b = readEndpoint(c.b, `${w}.b`, errors)
    if (typeof c.physical !== 'boolean' || typeof c.logical !== 'boolean' || (!c.physical && !c.logical)) {
      errors.push(`${w} requires physical and logical flags with at least one enabled`)
    } else if (a && b) {
      if (a.root === b.root) errors.push(`${w} must connect two different machines`)
      else if (c.delayMs !== undefined && (!c.logical || !isWhole(c.delayMs, 0) || c.delayMs > MAX_MACHINE_DELAY_MS)) {
        errors.push(`${w}.delayMs requires PLC wiring and a whole number from 0 to ${MAX_MACHINE_DELAY_MS}`)
      } else connections.push({ id: c.id, a, b, physical: c.physical, logical: c.logical, ...(c.delayMs !== undefined ? { delayMs: c.delayMs as number } : {}) })
    }
  })
  return connections
}

/**
 * Structural validation of an untrusted controller table. Returns a fresh copy holding only the known
 * fields, in a fixed key order, so two equal tables serialize identically. `at` prefixes each error
 * with where the table sits in its document.
 */
export function validateController(raw: unknown, at = 'controller'): { ok: true; controller: Controller } | { ok: false; errors: string[] } {
  return readController(raw, at, false)
}

function readController(raw: unknown, at: string, local: boolean): ReturnType<typeof validateController> {
  if (!isObject(raw)) return { ok: false, errors: [`${at} must be an object with "tasks" and "programs"`] }
  const errors: string[] = []
  if (raw.tasks !== undefined && !Array.isArray(raw.tasks)) errors.push(`${at}.tasks must be an array`)
  if (!Array.isArray(raw.programs)) errors.push(`${at}.programs must be an array`)

  const tasks: ControllerTask[] = []
  ;(Array.isArray(raw.tasks) ? raw.tasks : []).forEach((t: unknown, i: number) => {
    const w = `${at}.tasks[${i}]`
    if (!isObject(t)) {
      errors.push(`${w} must be an object`)
      return
    }
    const before = errors.length
    if (typeof t.name !== 'string' || !IDENT.test(t.name)) errors.push(`${w}.name must be ${IDENT_RULE}`)
    if (!isWhole(t.intervalMs, 1)) errors.push(`${w}.intervalMs must be a whole number of milliseconds, 1 or more`)
    if (!isWhole(t.priority, 0)) errors.push(`${w}.priority must be a whole number, 0 or more (0 is the highest)`)
    if (t.plc !== undefined && (typeof t.plc !== 'string' || !isControllerName(t.plc))) errors.push(`${w}.plc must name a controller, or be left out for the default one`)
    if (errors.length === before) tasks.push({ name: t.name as string, intervalMs: t.intervalMs as number, priority: t.priority as number, ...(t.plc !== undefined ? { plc: t.plc as string } : {}) })
  })

  const programs: ControllerProgram[] = []
  const roots = new Set<string>()
  const virtual = new Map<string, string>()
  ;(Array.isArray(raw.programs) ? raw.programs : []).forEach((p: unknown, i: number) => {
    const w = `${at}.programs[${i}]`
    if (!isObject(p)) {
      errors.push(`${w} must be an object`)
      return
    }
    const before = errors.length
    if (typeof p.name !== 'string' || !IDENT.test(p.name)) errors.push(`${w}.name must be ${IDENT_RULE}`)
    if (p.binding !== undefined && (!local || typeof p.binding !== 'string' || !IDENT.test(p.binding) || !p.type)) {
      errors.push(`${w}.binding must name the machine of a local PROGRAM instance`)
    }
    if (local && (p.machineRoot !== undefined || p.machinePlc !== undefined || p.plc !== undefined)) {
      errors.push(`${w} must run on its own PLC`)
    }
    if (p.type !== undefined && (typeof p.type !== 'string' || !IDENT.test(p.type))) {
      errors.push(`${w}.type must name a PROGRAM (${IDENT_RULE}), or be left out for the program that runs the code outside every PROGRAM`)
    }
    if (p.machineRoot !== undefined) {
      if (typeof p.machineRoot !== 'string' || !p.machineRoot.trim() || p.type === undefined) errors.push(`${w}.machineRoot requires a part id and a PROGRAM type`)
      else if (roots.has(p.machineRoot)) errors.push(`${w}.machineRoot is already attached to another instance`)
      else roots.add(p.machineRoot)
    }
    if (p.machinePlc !== undefined) {
      if (!p.machineRoot) errors.push(`${w}.machinePlc requires a machineRoot`)
      if (p.machinePlc !== null) {
        if (typeof p.machinePlc !== 'string' || !isControllerName(p.machinePlc)) errors.push(`${w}.machinePlc must name a virtual PLC`)
        else {
          const key = p.machinePlc.toUpperCase()
          if (virtual.has(key) && virtual.get(key) !== p.machinePlc) errors.push(`${w}.machinePlc must use the spelling "${virtual.get(key)}"`)
          virtual.set(key, p.machinePlc)
        }
        if (p.plc || tasks.some(t => t.plc && t.name.toLowerCase() === String(p.task).toLowerCase())) {
          errors.push(`${w} cannot run on both a named controller and a virtual machine PLC`)
        }
      }
    }
    const ports = readPorts(p.ports, `${w}.ports`, errors)
    if (ports.length && p.machineRoot === undefined) errors.push(`${w}.ports requires a machineRoot`)
    const parameters = readMachineParameters(p.parameters, `${w}.parameters`, errors, ports)
    if (parameters.length && p.machineRoot === undefined) errors.push(`${w}.parameters requires a machineRoot`)
    if (p.task !== undefined && (typeof p.task !== 'string' || !IDENT.test(p.task))) {
      errors.push(`${w}.task must name a task (${IDENT_RULE}), or be left out for a program that runs once each step`)
    }
    if (p.plc !== undefined && (typeof p.plc !== 'string' || !isControllerName(p.plc))) {
      errors.push(`${w}.plc must name a controller (a letter or underscore, then letters, digits and underscores), or be left out for the default one`)
    } else if (p.plc !== undefined && p.type === undefined) {
      errors.push(`${w} runs the code outside every PROGRAM, which only the default controller runs, so it names no controller`)
    } else if (p.plc !== undefined && p.task !== undefined) {
      errors.push(`${w} runs on task ${String(p.task)}, so it runs on that task's controller and names none of its own`)
    }
    if (errors.length === before) {
      programs.push({
        name: p.name as string,
        ...(p.binding !== undefined ? { binding: p.binding as string } : {}),
        ...(p.type !== undefined ? { type: p.type as string } : {}),
        ...(p.task !== undefined ? { task: p.task as string } : {}),
        ...(p.plc !== undefined ? { plc: p.plc as string } : {}),
        ...(p.machineRoot !== undefined ? { machineRoot: p.machineRoot as string } : {}),
        ...(p.machinePlc !== undefined ? { machinePlc: p.machinePlc as string | null } : {}),
        ...(ports.length ? { ports } : {}),
        ...(parameters.length ? { parameters } : {}),
      })
    }
  })

  const links: ControllerLink[] = []
  if (raw.links !== undefined && !Array.isArray(raw.links)) errors.push(`${at}.links must be an array`)
  const inputs = new Set<string>()
  ;(Array.isArray(raw.links) ? raw.links : []).forEach((link: unknown, i: number) => {
    const w = `${at}.links[${i}]`
    if (!isObject(link) || typeof link.from !== 'string' || !MACHINE_ENDPOINT.test(link.from) || typeof link.to !== 'string' || !MACHINE_ENDPOINT.test(link.to)) {
      errors.push(`${w} must name an output and an input`)
    } else if (link.connection !== undefined && !nonblank(link.connection)) {
      errors.push(`${w}.connection must name a machine connection`)
    } else if (inputs.has(link.to.toUpperCase())) {
      errors.push(`${w} repeats input ${link.to}`)
    } else {
      inputs.add(link.to.toUpperCase())
      links.push({ from: link.from, to: link.to, ...(link.connection !== undefined ? { connection: link.connection } : {}) })
    }
  })
  const connections = readConnections(raw.connections, `${at}.connections`, errors)
  const devices: PlcDevice[] = []
  if (local) {
    if (raw.devices !== undefined || raw.connections !== undefined || tasks.some(t => t.plc) || links.some(l => l.connection)) {
      errors.push(`${at} cannot contain another PLC or a line connection`)
    }
  } else if (raw.devices !== undefined) {
    if (!Array.isArray(raw.devices)) errors.push(`${at}.devices must be an array`)
    else {
      const taken = new Set<string>()
      const bound = new Set<string>()
      const outer = new Map(programs.map(p => [p.name, p]))
      for (const [i, d] of raw.devices.entries()) {
        const w = `${at}.devices[${i}]`
        if (!isObject(d) || typeof d.name !== 'string' || !isControllerName(d.name) ||
            typeof d.source !== 'string' || !isWhole(d.scanMs, 1) || !Array.isArray(d.tasks)) {
          errors.push(`${w} needs a PLC name, source text, tasks and a positive scan interval in milliseconds`)
          continue
        }
        const key = d.name.toUpperCase()
        if (taken.has(key)) errors.push(`${w} repeats PLC ${d.name}`)
        if (virtual.has(key) && virtual.get(key) !== d.name) errors.push(`${w} must use the spelling "${virtual.get(key)}"`)
        taken.add(key)
        const doc = readController(d, w, true)
        if (!doc.ok) { errors.push(...doc.errors); continue }
        for (const p of doc.controller.programs) {
          if (!p.binding) continue
          const target = outer.get(p.binding)
          if (target?.machinePlc !== d.name || target.type !== p.type || bound.has(p.binding)) {
            errors.push(`${w} has an invalid or repeated machine binding "${p.binding}"`)
          }
          bound.add(p.binding)
        }
        devices.push({ name: d.name, source: d.source, scanMs: d.scanMs as number, ...doc.controller })
      }
      for (const p of programs) if (p.machinePlc && taken.has(p.machinePlc.toUpperCase()) && !bound.has(p.name)) {
        errors.push(`${at} has no program on ${p.machinePlc} bound to ${p.name}`)
      }
    }
  }
  for (const link of links) for (const tag of [link.from, link.to]) {
    const split = tag.indexOf('::')
    if (split > 0 && !devices.some(d => d.name === tag.slice(0, split))) errors.push(`${at}.links names an unknown PLC in "${tag}"`)
  }
  if (errors.length) return { ok: false, errors }
  return { ok: true, controller: { tasks, programs, ...(links.length ? { links } : {}), ...(connections.length ? { connections } : {}), ...(devices.length ? { devices } : {}) } }
}

/** Do two tables describe the same controller? (Both are compared in validateController's key order.) */
export function sameController(a: Controller | null | undefined, b: Controller | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}
