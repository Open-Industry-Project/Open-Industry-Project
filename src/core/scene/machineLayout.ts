import { bodyAabb } from '../cargoAssembly'
import { quatFromYXZ } from '../math'
import { packageParamSpecs, partParamSpecs } from '../packageParams'
import { uniqueSiblingName } from '../parts/partDisplayName'
import { partFootprint } from '../parts/partGeometry'
import type { PartPackage } from '../parts/partPackage'
import { getPackage, withProbePackage } from '../parts/partRegistry'
import { qApply } from '../rig/rigPose'
import { SCENE_VERSION, type PartInstance, type SdkPart, type TagRefParamSpec } from '../types'
import { subtreeIds } from './hierarchy'
import { idAllocator } from './scene'

// A file can bring parts that the open project has never seen. Read their schemas before installing anything.
function definitions(library: readonly PartPackage[] = []) {
  const byId = new Map(library.map((p) => [p.id, p]))
  return (part: SdkPart): PartPackage => {
    const pkg = byId.get(part.packageId) ?? getPackage(part.packageId)
    if (!pkg) throw new Error(`Missing part definition "${part.packageId}" for "${part.id}".`)
    return pkg
  }
}

type Definitions = ReturnType<typeof definitions>

// Include dormant fields too. Turning a switch back on must never reconnect a copy to the original machine.
function references(part: PartInstance, resolve: Definitions) {
  const specs = part.type === 'part' ? packageParamSpecs(resolve(part)) : partParamSpecs(part)
  const params = part.params as Record<string, unknown>
  const refs = []
  for (const spec of specs) {
    if (spec.kind !== 'partRef' && spec.kind !== 'tagRef') continue
    const value = params[spec.key] ?? spec.default
    if (typeof value !== 'string') throw new Error(`Invalid reference in ${part.id}.${spec.key}.`)
    const name = spec.kind === 'tagRef' ? value.trim() : value
    if (name) refs.push({ spec, name })
  }
  return refs
}

function subtree(parts: readonly PartInstance[], root: string) {
  const selected = new Set(subtreeIds(parts, [root]))
  if (!selected.has(root)) throw new Error(`Machine root "${root}" is missing.`)
  return parts.filter((p) => selected.has(p.id))
}

function copyParts(parts: readonly PartInstance[], resolve: Definitions, root?: string, allocate?: ReturnType<typeof idAllocator>) {
  const copies = parts.map((p) => structuredClone(p))
  const ids = new Map<string, string>()
  for (const part of copies) {
    if (part.type === 'building') throw new Error('A machine cannot include the building.')
    if (ids.has(part.id)) throw new Error(`Duplicate part id "${part.id}" in the machine.`)
    ids.set(part.id, allocate ? allocate(part.type) : part.id)
  }
  for (const part of copies) {
    if (part.id === root) {
      if (part.parent !== undefined && ids.has(part.parent)) throw new Error(`Parent cycle at machine root "${root}".`)
      delete part.parent
    } else if (part.parent !== undefined) part.parent = ids.get(part.parent) ?? part.parent
    for (const { spec, name } of references(part, resolve)) {
      if (spec.kind !== 'partRef') continue
      const mapped = ids.get(name)
      if (!mapped) throw new Error(`${part.id}.${spec.key} refers to "${name}" outside the machine.`)
      if (allocate) (part.params as Record<string, unknown>)[spec.key] = mapped
    }
    part.id = ids.get(part.id)!
  }
  return copies
}

/** The selected subtree in scene order, detached from its surroundings. */
export function machineParts(parts: readonly PartInstance[], root: string, library?: readonly PartPackage[]): PartInstance[] {
  return copyParts(subtree(parts, root), definitions(library), root)
}

// Project the whole footprint onto world X. A conveyor can extend from its tail and a tilted part can stand on end.
function horizontalSpan(parts: readonly PartInstance[], resolve: Definitions) {
  let min = Infinity
  let max = -Infinity
  for (const part of parts) {
    if (part.type === 'building') continue
    const pkg = part.type === 'part' ? resolve(part) : undefined
    const fp = pkg && pkg !== getPackage(pkg.id)
      ? withProbePackage(pkg, (probe) => partFootprint({ ...part, packageId: probe.id } as SdkPart))
      : partFootprint(part)
    const q = quatFromYXZ(part.rotationX ?? 0, part.rotationY, part.rotationZ ?? 0)
    const centre = qApply(q, [fp.cx ?? 0, (fp.y0 + fp.y1) / 2, fp.cz ?? 0])
    const box = bodyAabb(centre, q, [fp.hx, (fp.y1 - fp.y0) / 2, fp.hz])
    min = Math.min(min, part.position[0] + box.min[0])
    max = Math.max(max, part.position[0] + box.max[0])
  }
  return { min, max }
}

/** Place selected branches together. Only a machine arriving from another project loses its external parent. */
export function cloneMachineSelection(parts: readonly PartInstance[], into: readonly PartInstance[], library?: readonly PartPackage[], importedRoot?: string): PartInstance[] {
  const resolve = definitions(library)
  const existing = [...into, ...parts]
  const allocate = idAllocator({ version: SCENE_VERSION, parts: existing })
  const copies = copyParts(parts, resolve, importedRoot, allocate)
  const right = horizontalSpan(into, resolve).max
  const dx = right === -Infinity ? 0 : right + 0.5 - horizontalSpan(copies, resolve).min
  const used = new Set(existing.map((p) => p.id))
  const siblings = [...into]
  const copiedIds = new Set(copies.map((p) => p.id))
  for (const part of copies) {
    if (used.has(part.id)) throw new Error(`Cannot allocate a unique part id for "${part.id}".`)
    used.add(part.id)
    part.position[0] += dx
    if (!Number.isFinite(part.position[0])) throw new Error(`Cannot place "${part.id}" beside the line.`)
    if (part.name && (!part.parent || !copiedIds.has(part.parent))) {
      part.name = uniqueSiblingName(siblings, part.parent, part.name)
      siblings.push(part)
    }
  }
  return copies
}

/** One new placement with fresh ids, leaving half a metre of clearance to the right of the line. */
export function cloneMachine(parts: readonly PartInstance[], root: string, into: readonly PartInstance[], library?: readonly PartPackage[]) {
  const source = subtree(parts, root)
  const copies = cloneMachineSelection(source, into, library, root)
  return { parts: copies, root: copies[source.findIndex((p) => p.id === root)]!.id }
}

export interface MachineSignal {
  tag: string
  direction: 'input' | 'output'
  stType?: TagRefParamSpec['stType']
  length?: number
}

/** Names already in use, even where an older part did not declare a type or direction. */
export function machineTagNames(parts: readonly PartInstance[], library?: readonly PartPackage[]): string[] {
  const resolve = definitions(library)
  const names = new Set<string>()
  for (const part of parts) {
    for (const { spec, name } of references(part, resolve)) if (spec.kind === 'tagRef') names.add(name)
  }
  return [...names]
}

/** Each configured signal once, in PLC direction. A sensor can also feed a reader in the same machine. */
export function machineSignals(parts: readonly PartInstance[], library?: readonly PartPackage[]): MachineSignal[] {
  const resolve = definitions(library)
  const signals = new Map<string, MachineSignal>()
  for (const part of parts) {
    for (const { spec, name } of references(part, resolve)) {
      if (spec.kind !== 'tagRef') continue
      if (!spec.dir) throw new Error(`${part.id}.${spec.key} has no signal direction.`)
      const key = name.toUpperCase()
      const prior = signals.get(key)
      if (prior && !!prior.length !== !!spec.length) {
        throw new Error(`Tag "${name}" is wired as both a scalar and an array. Choose separate names.`)
      }
      const signal: MachineSignal = prior ?? { tag: name, direction: 'output' }
      if (spec.length) signal.length = Math.max(signal.length ?? 0, spec.length)
      if (spec.dir === 'out') {
        if (signal.direction === 'input') throw new Error(`More than one part signal writes "${name}". Give each writer its own tag in the Inspector.`)
        signal.direction = 'input'
      }
      if (spec.stType && signal.stType && signal.stType !== spec.stType) {
        throw new Error(`Tag "${name}" has conflicting types ${signal.stType} and ${spec.stType}.`)
      }
      if (spec.stType) signal.stType = spec.stType
      signals.set(key, signal)
    }
  }
  return [...signals.values()]
}

/** Replace full tag names in one pass so swaps work and unmapped names keep their spelling. */
export function wireMachine(parts: readonly PartInstance[], mappings: ReadonlyMap<string, string>, library?: readonly PartPackage[]): PartInstance[] {
  const resolve = definitions(library)
  const byTag = new Map<string, string>()
  for (const [from, to] of mappings) {
    const key = from.trim().toUpperCase()
    if (byTag.has(key) && byTag.get(key) !== to) throw new Error(`Tag "${from}" has two different mappings.`)
    byTag.set(key, to)
  }
  return parts.map((part) => {
    let copy = part
    for (const { spec, name } of references(part, resolve)) {
      if (spec.kind !== 'tagRef') continue
      const next = byTag.get(name.toUpperCase())
      if (next === undefined) continue
      if (copy === part) copy = { ...part, params: { ...part.params } } as PartInstance
      const params = copy.params as Record<string, unknown>
      params[spec.key] = next
    }
    return copy
  })
}
