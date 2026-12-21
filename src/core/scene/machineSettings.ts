import type { Controller, MachineEndpoint, MachinePort } from '../controller'
import { partQuat } from '../frame'
import { partParamSpecs, withParamRows } from '../packageParams'
import { carryStand } from '../parts/partStand'
import { qApply, qConjugate, type Vec3 } from '../rig/rigPose'
import type { PartInstance } from '../types'
import { partsById } from './hierarchy'
import { alignMachinePorts, portsAligned } from './machinePorts'
import type { MachineParameter, MachineParameterTarget, MachineParameterValue } from './machineParameters'

export const AXES = { x: 0, y: 1, z: 2 } as const

export function machineLocalPosition(root: PartInstance, part: PartInstance): Vec3 {
  const [x, y, z] = root.position
  return qApply(qConjugate(partQuat(root)), [part.position[0] - x, part.position[1] - y, part.position[2] - z])
}

export function settingValue(value: MachineParameterValue, target: MachineParameterTarget): MachineParameterValue {
  if (typeof value !== 'number' || target.kind === 'plc') return value
  return value * (target.scale ?? 1) + (target.offset ?? 0)
}

function writeField(part: PartInstance, t: Extract<MachineParameterTarget, { kind: 'part' }>, value: MachineParameterValue) {
  const spec = partParamSpecs(part).find(s => s.key === t.key)!
  const fallback = spec.kind === 'boolean' ? spec.whenAbsent ?? spec.default : spec.default
  const previous = (part.params as Record<string, unknown>)[t.key] ?? fallback
  if (spec.kind === 'numberList' && t.row !== undefined && t.column !== undefined) {
    const rows = (previous as number[][]).map(r => r.slice())
    if (rows[t.row]![t.column] === value) return part
    rows[t.row]![t.column] = value as number
    return withParamRows(part, t.key, rows)
  }
  if (previous === value) return part
  const clear = spec.kind === 'text' && spec.product && spec.settings ? { [spec.settings]: '' } : {}
  return { ...part, params: { ...part.params, [t.key]: value, ...clear } } as PartInstance
}

/** Settings are applied on authoring. The simulator reads the same parts as the viewport. */
export function applyMachineSettings(parts: PartInstance[], root: string, ports: MachinePort[] | undefined, settings: MachineParameter[]) {
  const byId = new Map(partsById(parts))
  const origin = byId.get(root)!
  const positions = new Map<string, Partial<Record<0 | 1 | 2, number>>>()
  let fieldsChanged = false
  for (const setting of settings) for (const target of setting.targets) {
    if (target.kind === 'plc') continue
    const value = settingValue(setting.value, target)
    if (target.kind === 'part') {
      const part = byId.get(target.part)!
      const next = writeField(part, target, value)
      if (next !== part) { fieldsChanged = true; byId.set(part.id, next) }
    } else if (target.kind === 'port') {
      ports = ports?.map(port => {
        if (port.name !== target.port || !port.physical) return port
        const position: Vec3 = [...port.physical.position]
        position[AXES[target.axis]] = value as number
        return { ...port, physical: { ...port.physical, position } }
      })
    } else {
      const axes = positions.get(target.part) ?? {}
      axes[AXES[target.axis]] = value as number
      positions.set(target.part, axes)
    }
  }
  if (!positions.size && !fieldsChanged) return { parts, ports }
  // A child follows its parent on each free axis. Bound axes are measured in
  // the root's frame, including after a rotated import or alignment.
  const rotation = partQuat(origin)
  const offsets = new Map<string, Vec3>()
  const zero: Vec3 = [0, 0, 0]
  const offsetFor = (part: PartInstance): Vec3 => {
    const known = offsets.get(part.id)
    if (known) return known
    const parent = part.parent && byId.get(part.parent)
    offsets.set(part.id, zero)
    let delta = parent && part.id !== root ? offsetFor(parent) : zero
    const axes = positions.get(part.id)
    if (axes) {
      const local = machineLocalPosition(origin, part)
      delta = [...delta]
      for (const i of [0, 1, 2] as const) if (axes[i] !== undefined) delta[i] = axes[i] - local[i]
    }
    offsets.set(part.id, delta)
    return delta
  }
  const next = parts.map(p => {
    const part = byId.get(p.id)!
    if (!positions.size) return part
    const delta = offsetFor(part)
    if (delta === zero || Math.hypot(...delta) < 1e-10) return part
    const [x, y, z] = qApply(rotation, delta)
    const position: Vec3 = [part.position[0] + x, part.position[1] + y, part.position[2] + z]
    if (!position.every(Number.isFinite)) throw new Error('The setting moves a part outside the supported range.')
    return carryStand({ ...part, position }, y)
  })
  return { parts: next, ports }
}

/** Only carry physically joined peers that were seated before the edit. An
 * unrelated displaced machine must not snap back when a setting is applied. */
export function keepMachineConnections(
  oldParts: PartInstance[], before: Controller, parts: PartInstance[], after: Controller, root: string,
): PartInstance[] {
  const connections = after.connections?.filter(c => c.physical)
  if (!connections?.length) return parts
  const lookup = (controller: Controller) => {
    const byRoot = new Map(controller.programs.map(p => [p.machineRoot, p]))
    return (end: MachineEndpoint) => byRoot.get(end.root)?.ports?.find(p => p.name === end.port)
  }
  const old = lookup(before), port = lookup(after)
  const joined = new Map<string, [MachineEndpoint, MachineEndpoint][]>()
  const add = (a: MachineEndpoint, b: MachineEndpoint) => {
    if (!joined.has(a.root)) joined.set(a.root, [])
    joined.get(a.root)!.push([a, b])
  }
  for (const { a, b } of connections) { add(a, b); add(b, a) }
  const reached = new Set([root])
  for (const id of reached) for (const [a, b] of joined.get(id) ?? []) {
    const left = old(a), right = old(b)
    if (!left || !right || !portsAligned(oldParts, a, left, b, right)) continue
    const ap = port(a)!, bp = port(b)!
    if (!portsAligned(parts, a, ap, b, bp)) {
      if (reached.has(b.root)) throw new Error('This change would separate a closed loop of machines. Disconnect a port first.')
      parts = alignMachinePorts(parts, a, ap, b, bp)
    }
    reached.add(b.root)
  }
  return parts
}
