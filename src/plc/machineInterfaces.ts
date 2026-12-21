// Connections describe which ports meet. Their PLC links carry values at runtime.
import type { Controller, ControllerLink, ControllerProgram, MachineConnection, MachineEndpoint, MachinePort } from '../core/controller'
import { alignMachinePorts, machinePortPose, physicalPortIssues, portsAligned } from '../core/scene/machinePorts'
import { machineTargetErrors } from '../core/scene/machineParameters'
import type { PartInstance } from '../core/types'
import { MAX_MACHINE_DELAY_MS } from '../core/machinePlc'
import type { WiringProgram } from './link/plcLink'
import { allLinks } from './deviceLink'
import { arrayPort } from './arrayPorts'
import { plcParameterAccepts } from './machineParameters'
import { partDrivenInputs, wiredBindings } from './wiring'

export interface MachineJoin extends Omit<MachineConnection, 'id'> {
  mappings?: Pick<ControllerLink, 'from' | 'to'>[]
}
export interface MachinePreview {
  parts: PartInstance[]
  links: ControllerLink[]
  issues: string[]
}

type Direction = 'input' | 'output'
const TRANSFER = [
  ['ProductAvailable', 'out'], ['TransferRequest', 'out'],
  ['ReadyToReceive', 'in'], ['TransferAccepted', 'in'],
] as const

/** Each signal has one producer. The two ends may bind different local variable names. */
export function materialTransferSignals(direction: 'in' | 'out'): { name: string; direction: Direction }[] {
  return TRANSFER.map(([name, writer]) => ({ name, direction: writer === direction ? 'output' : 'input' }))
}

type Signal = { name: string; peer?: string; tag: string; direction: Direction; type: string }
type Endpoint = { program: ControllerProgram; port: MachinePort; signals: Signal[] }
const key = (s: string) => s.toUpperCase()
const same = (a: MachineEndpoint, b: MachineEndpoint) => a.root === b.root && a.port === b.port

/** Read each declaration list once for the entire line. A runtime link includes aliases in those lists. */
export function portDeclarations(plc: WiringProgram | null) {
  const inputs = new Set(plc?.inputs)
  const outputs = new Set(plc?.outputs)
  const locals = new Set(plc?.bindable)
  return (tag: string) => {
    const array = arrayPort(plc?.arrayPorts, tag)
    if (array?.dir && tag.startsWith(array.name + '[')) {
      const direction: Direction = array.dir === 'in' ? 'input' : 'output'
      return { direction, type: array.type }
    }
    const info = plc?.varInfo?.(tag) ?? plc?.vars?.[tag]
    const direction: Direction | null = inputs.has(tag) ? 'input' : outputs.has(tag) ? 'output' : null
    if (!direction || !info || info.constant || info.location || info.type === 'ENUM' || locals.has(tag)) return null
    return { direction, type: info.type }
  }
}

export function portSignals(program: ControllerProgram, port: MachinePort, lookup: ReturnType<typeof portDeclarations>): Signal[] {
  const where = program.name + '.' + port.name
  const signals: Signal[] = []
  for (const signal of port.signals ?? []) {
    const tag = program.name + '.' + signal.variable
    const info = lookup(tag)
    if (!info) {
      throw new Error(`${where} needs an elementary VAR_INPUT or VAR_OUTPUT named "${tag}".`)
    }
    if (signals.some((s) => s.tag === tag)) throw new Error(`${where} maps more than one signal to "${tag}".`)
    signals.push({ name: signal.name, peer: signal.peer, tag, ...info })
  }
  if (port.protocol === 'material-transfer') {
    // A purely logical transfer can infer its role from the request writer.
    const role = port.physical?.direction ?? (signals.find((s) => s.name === 'TransferRequest')?.direction === 'output' ? 'out' : 'in')
    if (role === 'both') throw new Error(`${where} needs an infeed or outfeed role for material transfer.`)
    const required = materialTransferSignals(role)
    for (const r of required) {
      const s = signals.find((item) => item.name === r.name)
      if (!s || s.direction !== r.direction || s.type !== 'BOOL' || (s.peer && s.peer !== r.name)) {
        throw new Error(`${where} requires a BOOL ${r.direction} for ${r.name}.`)
      }
    }
    if (signals.length !== required.length) throw new Error(`${where} must expose exactly the four material-transfer signals.`)
  }
  return signals
}

function automatic(a: Endpoint, b: Endpoint): ControllerLink[] {
  return a.signals.flatMap((input) => {
    if (input.direction !== 'input') return []
    const output = b.signals.find((s) => s.direction === 'output' &&
      key(input.peer ?? input.name) === key(s.name) && (!s.peer || key(s.peer) === key(input.name)))
      ?? b.signals.find((s) => s.direction === 'output' && !input.peer && s.peer && key(s.peer) === key(input.name))
    return output ? [{ from: output.tag, to: input.tag }] : []
  })
}

function mappings(a: Endpoint, b: Endpoint, links: readonly ControllerLink[], issues: string[]) {
  if (!a.signals.length || !b.signals.length) issues.push('Both ports need PLC signals to connect logically.')
  if (a.port.protocol !== b.port.protocol) issues.push('The ports use different interface protocols.')
  if (!links.length) issues.push('The ports need at least one output mapped to an input.')
  const targets = new Set<string>()
  for (const { from, to } of links) {
    const side = a.signals.some((s) => s.tag === from) ? a : b
    const output = side.signals.find((s) => s.tag === from && s.direction === 'output')
    const input = (side === a ? b : a).signals.find((s) => s.tag === to && s.direction === 'input')
    if (!output || !input) issues.push(`"${from}" must drive an input on the opposite port. Check "${to}".`)
    else if (output.type !== input.type) issues.push(`"${from}" is ${output.type}, but "${to}" is ${input.type}.`)
    else if (a.port.protocol === 'material-transfer' && output.name !== input.name) {
      issues.push(`Map ${output.name} to its matching material-transfer signal.`)
    } else if ((input.peer && key(input.peer) !== key(output.name)) || (output.peer && key(output.peer) !== key(input.name))) {
      issues.push(`"${from}" and "${to}" do not match their declared peer names.`)
    }
    targets.add(to)
  }
  for (const s of [...a.signals, ...b.signals]) {
    if (s.direction === 'input' && !targets.has(s.tag)) issues.push(`Choose a source for "${s.tag}".`)
  }
}

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e)

function endpointReader(table: Controller, surface: WiringProgram | null) {
  const machines = new Map(table.programs.map((p) => [p.machineRoot, p]))
  const lookup = portDeclarations(surface)
  const checked = new Map<ControllerProgram, Map<string, Endpoint>>()
  return (end: MachineEndpoint): Endpoint => {
    const program = machines.get(end.root)
    const port = program?.ports?.find((item) => item.name === end.port)
    if (!program || !port) throw new Error(`No machine port "${end.port}" on "${end.root}".`)
    const ports = checked.get(program) ?? new Map<string, Endpoint>()
    const hit = ports.get(port.name)
    if (hit) return hit
    const result = { program, port, signals: portSignals(program, port, lookup) }
    ports.set(port.name, result)
    checked.set(program, ports)
    return result
  }
}

/** A configurable input has exactly one source, including when an assigned PLC
 * has internal links or the scene uses a bare alias for one of its variables. */
function parameterIssues(parts: readonly PartInstance[], table: Controller, surface: WiringProgram | null): string[] {
  if (!table.programs.some(p => p.parameters?.some(param => param.targets.some(t => t.kind === 'plc')))) return []
  const read = portDeclarations(surface)
  const aliases = surface?.aliases
  const writers = partDrivenInputs(parts, aliases && 'get' in aliases ? aliases : new Map(aliases), surface?.arrayPorts)
  const linked = new Set(allLinks(table).map(l => l.to))
  const configured = new Set<string>()
  const issues: string[] = []
  for (const p of table.programs) {
    for (const param of p.parameters ?? []) {
      for (const target of param.targets) {
        if (target.kind !== 'plc') continue
        const tag = p.name + '.' + target.variable
        const at = `Machine parameter "${param.name}" on "${tag}"`
        const input = read(tag)
        if (input?.direction !== 'input') issues.push(`${at} requires a declared elementary VAR_INPUT.`)
        else if (!plcParameterAccepts(input.type, param.value) || !plcParameterAccepts(input.type, param.default)) {
          issues.push(`${at} needs a value and default that fit ${input.type}.`)
        }
        if (writers.has(tag)) issues.push(`A part already writes "${tag}". Disconnect it before configuring this input.`)
        if (linked.has(tag)) issues.push(`A PLC link already drives "${tag}". Disconnect it before configuring this input.`)
        if (p.ports?.some(port => port.signals?.some(signal => signal.variable === target.variable))) {
          issues.push(`${at} conflicts with a machine port. Choose an input that is not exposed as a signal.`)
        }
        if (configured.has(tag)) issues.push(`More than one machine parameter drives "${tag}".`)
        configured.add(tag)
      }
    }
  }
  return issues
}

/** Check the authored geometry and the actual links. Never infer a missing wire during a run. */
export function machineAssemblyIssues(parts: readonly PartInstance[], table: Controller | null | undefined, surface: WiringProgram | null): string[] {
  if (!table || (!table.connections?.length && !table.programs.some((p) => p.machinePlc || p.ports?.length || p.parameters?.length) && !table.links?.some((l) => l.connection))) return []
  const issues = machineTargetErrors(table, parts)
  issues.push(...parameterIssues(parts, table, surface))
  const roots = new Set(parts.filter((p) => p.type === 'part' || p.type === 'group').map((p) => p.id))
  const endpoint = endpointReader(table, surface)
  for (const p of table.programs) {
    if (!p.ports?.length && !p.machinePlc && !p.parameters?.length) continue
    if (!p.machineRoot || !roots.has(p.machineRoot)) {
      issues.push(`Machine "${p.name}" has no root in the scene.`)
      continue
    }
    for (const port of p.ports ?? []) {
      try {
        if (port.physical) machinePortPose(parts, p.machineRoot, port)
        endpoint({ root: p.machineRoot, port: port.name })
      } catch (e) { issues.push(errorText(e)) }
    }
  }
  const grouped = new Map<string, ControllerLink[]>()
  for (const l of table.links ?? []) {
    if (!l.connection) continue
    const set = grouped.get(l.connection) ?? []
    set.push(l)
    grouped.set(l.connection, set)
  }
  const occupied = new Set<string>()
  for (const join of table.connections ?? []) {
    const links = grouped.get(join.id) ?? []
    grouped.delete(join.id)
    try {
      const a = endpoint(join.a)
      const b = endpoint(join.b)
      const why: string[] = []
      if (join.delayMs && (a.program.machinePlc ?? null) === (b.program.machinePlc ?? null)) {
        why.push('A network delay requires two different PLCs.')
      }
      if (join.a.root === join.b.root) why.push('Choose two different machines.')
      if (join.physical) {
        for (const end of [join.a, join.b]) {
          const id = JSON.stringify([end.root, end.port])
          if (occupied.has(id)) why.push(`Port "${end.port}" already has a physical connection.`)
          occupied.add(id)
        }
        why.push(...physicalPortIssues(a.port, b.port))
        if (!why.length && !portsAligned(parts, join.a, a.port, join.b, b.port)) why.push('The ports are out of alignment. Reconnect or move the machines together.')
      }
      if (join.logical) mappings(a, b, links, why)
      else if (links.length) why.push('A physical-only connection has PLC links.')
      if (!join.logical && !join.physical) why.push('Choose physical alignment or PLC wiring.')
      for (const issue of why) issues.push(`${a.program.name}.${a.port.name} / ${b.program.name}.${b.port.name} — ${issue}`)
    } catch (e) { issues.push(errorText(e)) }
  }
  for (const id of grouped.keys()) issues.push(`PLC links refer to missing machine connection "${id}".`)
  return [...new Set(issues)]
}

export function assertMachineAssembly(parts: readonly PartInstance[], table: Controller | null | undefined, surface: WiringProgram | null): void {
  const issues = machineAssemblyIssues(parts, table, surface)
  if (issues.length) throw new Error(issues.join('\n'))
}

/** A complete proposed edit. Commit precisely the poses and links that passed the preview checks. */
export function planMachineJoin(original: PartInstance[], table: Controller, surface: WiringProgram | null, join: MachineJoin) {
  let parts = original
  const issues: string[] = []
  let links: ControllerLink[] = []
  let n = 1
  const used = new Set(table.connections?.map((c) => c.id))
  while (used.has('join-' + n)) n++
  const connection: MachineConnection = {
    id: 'join-' + n, a: { root: join.a?.root, port: join.a?.port }, b: { root: join.b?.root, port: join.b?.port },
    physical: join.physical, logical: join.logical,
    ...(join.delayMs !== undefined ? { delayMs: join.delayMs } : {}),
  }
  let controller = table
  try {
    const endpoint = endpointReader(table, surface)
    const a = endpoint(connection.a)
    const b = endpoint(connection.b)
    if (join.delayMs !== undefined && (!join.logical || !Number.isInteger(join.delayMs) || join.delayMs < 0 || join.delayMs > MAX_MACHINE_DELAY_MS)) {
      throw new Error(`Network delay requires PLC wiring and a whole number of milliseconds from 0 to ${MAX_MACHINE_DELAY_MS}.`)
    }
    if (join.a.root === join.b.root) throw new Error('Choose two different machines.')
    if (typeof join.physical !== 'boolean' || typeof join.logical !== 'boolean' || (!join.logical && !join.physical)) {
      throw new Error('Choose physical alignment, PLC wiring or both.')
    }
    if (join.physical && !physicalPortIssues(a.port, b.port).length) {
      parts = alignMachinePorts(parts, join.a, a.port, join.b, b.port)
    }
    if (join.logical) {
      const requested = join.mappings ?? [...automatic(a, b), ...automatic(b, a)]
      links = requested.map(({ from, to }) => ({ from, to, connection: connection.id }))
    }
    if (table.connections?.some((c) => c.logical && join.logical &&
      ((same(c.a, join.a) && same(c.b, join.b)) || (same(c.a, join.b) && same(c.b, join.a))))) {
      issues.push('These interfaces are already wired together.')
    }
    controller = { ...table, connections: [...(table.connections ?? []), connection],
      ...(links.length ? { links: [...(table.links ?? []), ...links] } : {}) }
    issues.push(...machineAssemblyIssues(parts, controller, surface))
    if (surface && controller.links?.length) wiredBindings(parts, surface, controller.links)
  } catch (e) { issues.push(errorText(e)) }
  return { parts, controller, connection, links, issues: [...new Set(issues)] }
}
