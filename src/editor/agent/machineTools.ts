// Agent tools for attached machines, ports, connections and virtual PLC assignment (docs/agent-tools.md).

import type { MachineEndpoint, MachinePort } from '../../core/controller'
import type { MachineParameterValue } from '../../core/scene/machineParameters'
import { MAX_MACHINE_DELAY_MS, PROJECT_PLC } from '../../core/machinePlc'
import { suggestPhysicalPort } from '../../core/scene/machinePorts'
import type { MachineJoin } from '../program/machineInterfaces'
import { AGENT_LABEL, AgentToolError, assertEditable, optBool, optNum, optObj, optStr, str, type AgentTool, type JsonSchema } from './toolKit'

const text = { type: 'string', minLength: 1 }
const vector = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }
function object(properties: JsonSchema, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}
const end = object({ root: text, port: text }, ['root', 'port'])
const joinFields = {
  a: end,
  b: end,
  physical: { type: 'boolean' },
  logical: { type: 'boolean' },
  delayMs: { type: 'integer', minimum: 0, maximum: MAX_MACHINE_DELAY_MS },
  mappings: { type: 'array', items: object({ from: text, to: text }, ['from', 'to']) },
}
const join = object(joinFields, ['a', 'b', 'physical', 'logical'])
const portSchema = object(
  {
    name: text,
    protocol: text,
    physical: object(
      {
        anchor: text,
        position: vector,
        rotation: vector,
        direction: { enum: ['in', 'out', 'both'] },
        kind: text,
        width: { type: 'number', exclusiveMinimum: 0 },
        products: { type: 'array', items: text },
      },
      ['position', 'rotation', 'direction', 'kind'],
    ),
    signals: { type: 'array', items: object({ name: text, variable: text, peer: text }, ['name', 'variable']) },
  },
  ['name'],
)

function parseJoin(args: Record<string, unknown>): MachineJoin {
  const endpoint = (name: string): MachineEndpoint => {
    const v = optObj(args, name) ?? {}
    return { root: str(v, 'root'), port: str(v, 'port') }
  }
  const physical = optBool(args, 'physical')
  const logical = optBool(args, 'logical')
  if (physical === undefined || logical === undefined) throw new AgentToolError('Specify both physical and logical.')
  if (args.mappings !== undefined && !Array.isArray(args.mappings)) throw new AgentToolError('mappings must be an array of {from, to}.')
  const mappings = args.mappings?.map((m) => ({ from: str(m as Record<string, unknown>, 'from'), to: str(m as Record<string, unknown>, 'to') }))
  return { a: endpoint('a'), b: endpoint('b'), physical, logical, mappings, delayMs: optNum(args, 'delayMs') }
}

export const getMachines: AgentTool = {
  name: 'get_machines',
  description:
    'List attached machines, ports, parameters, connections and live virtual PLC states. Pass root (+ optional anchor) to suggest ports, or previewConnection to preview connecting two ports.',
  inputSchema: object({ root: text, anchor: text, previewConnection: join }),
  async run({ store, controller }, args) {
    const s = store.getState()
    const preview = optObj(args, 'previewConnection')
    if (preview) {
      const { projectPorts } = await import('../program/machines')
      const { previewMachines } = await import('../program/machineInterfaces')
      const { issues, parts, links } = previewMachines(s, await projectPorts(s), parseJoin(preview))
      const poses = parts.flatMap((p, i) =>
        p === s.scene.parts[i] ? [] : [{ id: p.id, position: p.position, rotation: [p.rotationX ?? 0, p.rotationY, p.rotationZ ?? 0] }],
      )
      return { compatible: !issues.length, issues, poses, links }
    }
    const { inspectMachines } = await import('../program/machineInterfaces')
    const report = { ...(await inspectMachines(s, controller?.plcWatch)), machinePlcs: controller?.sim?.plcState?.machinePlcs ?? [] }
    const root = optStr(args, 'root')
    if (!root) return report
    const anchor = optStr(args, 'anchor') ?? root
    return { ...report, suggested: (['in', 'out'] as const).map((dir) => suggestPhysicalPort(s.scene.parts, root, anchor, dir)) }
  },
}

export const editMachine: AgentTool = {
  name: 'edit_machine',
  description:
    'Edit machines while stopped in one undo step. Actions: configure (root, values), attach (root, mapping, existing or source+name), ' +
    'assign_plc (root, name or "$project"), set_port (root, port/previousName or remove), connect (a, b, physical, logical, delayMs?, mappings?), disconnect (id).',
  inputSchema: object(
    {
      action: { type: 'string', enum: ['configure', 'attach', 'assign_plc', 'set_port', 'connect', 'disconnect'] },
      root: text,
      values: { type: 'object', minProperties: 1, additionalProperties: { type: ['boolean', 'number', 'string'] } },
      existing: text,
      name: text,
      source: text,
      mapping: { type: 'object', additionalProperties: text },
      port: portSchema,
      previousName: text,
      remove: text,
      id: text,
      ...joinFields,
    },
    ['action'],
  ),
  async run({ store }, args) {
    assertEditable(store)
    const action = str(args, 'action')
    if (action === 'configure') {
      const root = str(args, 'root')
      const values = optObj(args, 'values')
      if (!values || !Object.keys(values).length || Object.values(values).some((v) => typeof v !== 'boolean' && typeof v !== 'string' && !Number.isFinite(v))) {
        throw new AgentToolError('Provide settings as names mapped to numbers, strings or booleans.')
      }
      const { configureMachine } = await import('../program/machineParameters')
      await configureMachine(store, root, values as Record<string, MachineParameterValue>, `${AGENT_LABEL}: configure machine`)
      return { root, parameters: store.getState().controller?.programs.find((p) => p.machineRoot === root)?.parameters }
    }
    if (action === 'assign_plc') {
      const { setMachinePlc, attachedProgram } = await import('../program/machines')
      const root = str(args, 'root')
      const name = str(args, 'name')
      await setMachinePlc(store, root, name === PROJECT_PLC ? null : name, `${AGENT_LABEL}: assign machine PLC`)
      return { root, name: attachedProgram(store.getState(), root)?.machinePlc ?? PROJECT_PLC }
    }
    if (action === 'attach') {
      const { attachMachine } = await import('../program/machines')
      const existing = optStr(args, 'existing')
      if (existing && (args.source !== undefined || args.name !== undefined)) throw new AgentToolError('Choose either existing or source and name.')
      const choice = existing ? { existing } : { source: str(args, 'source'), name: str(args, 'name') }
      const mapping = optObj(args, 'mapping') ?? {}
      return attachMachine(store, str(args, 'root'), choice, new Map(Object.keys(mapping).map((k) => [k, str(mapping, k)])), `${AGENT_LABEL}: attach machine`)
    }
    if (action === 'set_port') {
      const { removeMachinePort, saveMachinePort } = await import('../program/machineInterfaces')
      const root = str(args, 'root')
      const port = optObj(args, 'port')
      const remove = optStr(args, 'remove')
      if (remove && !port) removeMachinePort(store, root, remove, `${AGENT_LABEL}: remove machine port`)
      else if (!remove && port) await saveMachinePort(store, root, port as unknown as MachinePort, optStr(args, 'previousName'), `${AGENT_LABEL}: save machine port`)
      else throw new AgentToolError('Specify one of port or remove.')
      return { root, ports: store.getState().controller?.programs.find((p) => p.machineRoot === root)?.ports ?? [] }
    }
    if (action === 'connect') {
      const { connectMachines } = await import('../program/machineInterfaces')
      return connectMachines(store, parseJoin(args), `${AGENT_LABEL}: connect machines`)
    }
    if (action === 'disconnect') {
      const id = str(args, 'id')
      const { disconnectMachines } = await import('../program/machineInterfaces')
      disconnectMachines(store, id, `${AGENT_LABEL}: disconnect machines`)
      return { disconnected: id }
    }
    throw new AgentToolError(`unknown machine action '${action}'`)
  },
}

export const machineTools: AgentTool[] = [getMachines, editMachine]
