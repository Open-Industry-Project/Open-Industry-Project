import { validateController, type Controller, type MachineEndpoint, type MachinePort } from '../../core/controller'
import { defineMessages, t } from '../../core/i18n'
import { PROJECT_PLC } from '../../core/machinePlc'
import { withoutConnections, withoutParameterTargets } from '../../core/scene/machineReferences'
import { machinePortPose } from '../../core/scene/machinePorts'
import { assertMachineAssembly, machineAssemblyIssues, planMachineJoin, portDeclarations, portSignals, type MachineJoin, type MachinePreview } from '../../plc/machineInterfaces'
import type { ProgramSurface } from '../../plc/programSurface'
import type { ArrayPort } from '../../plc/arrayPorts'
import { allLinks } from '../../plc/machineControllers'
import { wiredBindings } from '../../plc/wiring'
import type { EditorState, EditorStore } from '../store/store'
import { attachedProgram, editable, machineTable, projectPorts, selectedMachine, unchanged } from './machines'

export { materialTransferSignals, type MachineJoin, type MachinePreview } from '../../plc/machineInterfaces'

const M = defineMessages('machineInterfaces', {
  missing: 'Select a machine with an attached PLC program.',
  unknown: 'No port named {name} belongs to this machine.',
  busy: 'Disconnect {name} before removing it.',
  save: 'Save machine port {name}',
  remove: 'Remove machine port {name}',
  join: 'Connect machines',
  leave: 'Disconnect machines',
  lost: 'This machine connection no longer exists.',
})

function checkedController(table: Controller): Controller {
  const result = validateController(table)
  if (!result.ok) throw new Error(result.errors.join('\n'))
  return result.controller
}

export function interfaceIssues(state: EditorState, surface: ProgramSurface | null): string[] {
  const issues = machineAssemblyIssues(state.scene.parts, state.controller, surface)
  if (surface && state.controller && (state.controller.links?.length || state.controller.devices?.some(d => d.links?.length))) {
    try { wiredBindings(state.scene.parts, surface, allLinks(state.controller)) }
    catch (e) { issues.push(e instanceof Error ? e.message : String(e)) }
  }
  return issues
}

/** Geometry, declarations and current values by name. A broken port stays visible for repair. */
export async function inspectMachines(state: EditorState, watch?: Readonly<Record<string, unknown>> | null, checked?: ProgramSurface) {
  const issues: string[] = []
  let surface: ProgramSurface | null = checked ?? null
  if (!surface && (state.stProgram.trim() || state.controller?.devices?.length)) {
    try { surface = await projectPorts(state) }
    catch (e) { issues.push(e instanceof Error ? e.message : String(e)) }
  }
  issues.push(...interfaceIssues(state, surface))
  const table = state.controller
  const lookup = portDeclarations(surface)
  const banks = new Map<string, ArrayPort[]>()
  for (const { name, dir, type, lo, hi, suffix } of surface?.arrayPorts ?? []) {
    const dot = name.indexOf('.')
    if (!dir || dot < 1) continue
    const instance = name.slice(0, dot)
    const columns = banks.get(instance) ?? []
    columns.push({ name: name.slice(dot + 1), dir, type, lo, hi, ...(suffix && { suffix }) })
    banks.set(instance, columns)
  }
  const byId = new Map(state.scene.parts.map((part) => [part.id, part]))
  const machines = (table?.programs ?? []).flatMap((p) => {
    const root = p.machineRoot
    if (!root) return []
    const part = byId.get(root)
    const ports = (p.ports ?? []).map((port) => {
      try {
        const pose = machinePortPose(state.scene.parts, root, port)
        const signals = portSignals(p, port, lookup).map((s) => ({ ...s, ...(watch ? { value: watch[s.tag] } : {}) }))
        return { ...port, pose, declarations: signals }
      } catch (e) { return { ...port, error: e instanceof Error ? e.message : String(e) } }
    })
    const device = table?.devices?.find(d => d.name === p.machinePlc)
    const local = device?.programs.find(q => q.binding === p.name)
    const task = (device ?? table)?.tasks.find(t => t.name.toUpperCase() === (local ?? p).task?.toUpperCase())
    return [{ root, name: p.name, type: p.type, task: task?.name, intervalMs: task?.intervalMs, ...(local && { local: local.name }),
      machinePlc: p.machinePlc ?? PROJECT_PLC, position: part?.position, ports,
      ...(banks.has(p.name) && { arrays: banks.get(p.name) }),
      ...(p.parameters?.length && { parameters: p.parameters }) }]
  })
  return { machines, connections: table?.connections ?? [], links: table?.links ?? [], issues }
}

export async function saveMachinePort(store: EditorStore, root: string, port: MachinePort, previousName?: string, label?: string): Promise<void> {
  const s = store.getState()
  editable(s)
  const p = attachedProgram(s, root)
  if (!s.controller || !p) throw new Error(t(M.missing))
  selectedMachine(s, root)
  const ports = [...(p.ports ?? [])]
  if (previousName === undefined) ports.push(port)
  else {
    const i = ports.findIndex((item) => item.name === previousName)
    if (i < 0) throw new Error(t(M.unknown, { name: previousName }))
    ports[i] = port
  }
  const rename = (end: MachineEndpoint) => end.root === root && end.port === previousName ? { root, port: port.name } : end
  const parameters = p.parameters?.map(setting => ({
    ...setting,
    targets: setting.targets.map(t => t.kind === 'port' && t.port === previousName ? { ...t, port: port.name } : t),
  }))
  const controller = checkedController({
    ...s.controller,
    programs: s.controller.programs.map((q) => q === p ? { ...q, ports, parameters } : q),
    connections: s.controller.connections?.map((c) => ({ ...c, a: rename(c.a), b: rename(c.b) })),
  })
  const surface = await projectPorts(s)
  assertMachineAssembly(s.scene.parts, controller, surface)
  unchanged(store, s)
  store.commitProgram(label ?? t(M.save, { name: port.name }), { controller })
}

export function removeMachinePort(store: EditorStore, root: string, name: string, label?: string): void {
  const s = store.getState()
  editable(s)
  const p = attachedProgram(s, root)
  if (!s.controller || !p?.ports?.some((port) => port.name === name)) throw new Error(t(M.unknown, { name }))
  if (s.controller.connections?.some((c) => [c.a, c.b].some((e) => e.root === root && e.port === name))) {
    throw new Error(t(M.busy, { name }))
  }
  const { ports, ...rest } = p
  const remaining = ports.filter((port) => port.name !== name)
  const next = withoutParameterTargets({ ...rest, ...(remaining.length ? { ports: remaining } : {}) }, undefined, new Set([name]))
  const programs = s.controller.programs.map((q) => q === p ? next : q)
  store.commitProgram(label ?? t(M.remove, { name }), { controller: { ...s.controller, programs } })
}

export function previewMachines(state: EditorState, surface: ProgramSurface | null, request: MachineJoin): MachinePreview {
  const { parts, links, issues } = planMachineJoin(state.scene.parts, machineTable(state), surface, request)
  return { parts, links, issues }
}

export async function connectMachines(store: EditorStore, request: MachineJoin, label?: string) {
  const s = store.getState()
  editable(s)
  const surface = await projectPorts(s)
  const plan = planMachineJoin(s.scene.parts, machineTable(s), surface, request)
  if (plan.issues.length) throw new Error(plan.issues.join('\n'))
  const controller = checkedController(plan.controller)
  unchanged(store, s)
  store.commitProgram(label ?? t(M.join), { controller }, plan.parts === s.scene.parts ? undefined : { scene: { ...s.scene, parts: plan.parts } })
  return plan.connection
}

export function disconnectMachines(store: EditorStore, id: string, label?: string): void {
  const s = store.getState()
  editable(s)
  if (!s.controller?.connections?.some((c) => c.id === id)) throw new Error(t(M.lost))
  const controller = withoutConnections(s.controller, (c) => c.id === id)
  store.commitProgram(label ?? t(M.leave), { controller })
}
