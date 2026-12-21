import type { Controller, ControllerProgram } from '../../core/controller'
import { isKnownDialect } from '../../core/dialect'
import { defineMessages, t } from '../../core/i18n'
import { controllerOf } from '../../core/io/controllerTag'
import { duplicateParts, type DuplicateOptions } from '../../core/parts/partDuplicate'
import { subtreeIds } from '../../core/scene/hierarchy'
import { cloneMachineSelection, machineTagNames, wireMachine } from '../../core/scene/machineLayout'
import { machineTargetErrors } from '../../core/scene/machineParameters'
import type { PartInstance, SceneJSON } from '../../core/types'
import { machineSchedule, placeMachineSchedule } from '../program/machineCopies'
import { reservedPlcs } from '../program/machineName'
import type { EditorState, EditorStore } from './store'
import type { ClipboardContent } from './storeClipboard'

const M = defineMessages('storeMachines', {
  copy: 'Select the machine root and use Duplicate to copy it here, or Export Machine and Import Machine to move it between projects.',
  stopped: 'Stop the simulation and open the editable PLC program before duplicating or deleting a machine.',
  duplicate: 'Duplicate machine',
  rename: 'Machine copies get their own PLC instance. Omit custom tag renames and suffixes.',
  changed: 'The machine or the project changed. Try duplicating it again.',
  aliases: 'Fix the PLC program before duplicating this machine so its current connections can be preserved.',
  wiring: 'The tag {tag} is outside the attached program {name}. Reconnect it before duplicating this machine.',
})

type MachineStore = Pick<EditorStore, 'getState' | 'commitProgram' | 'setState' | 'flashViewportHint'>
type Attached = ControllerProgram & { machineRoot: string }

function attached(s: EditorState, ids: ReadonlySet<string>): Attached[] {
  if (s.packageEdit || !s.controller) return []
  return s.controller.programs.filter((p): p is Attached => !!p.machineRoot && ids.has(p.machineRoot))
}

function editable(store: MachineStore): boolean {
  const s = store.getState()
  if (s.readOnly || s.packageEdit || s.running || s.plcModule || s.plcModuleHeld || !isKnownDialect(s.stDialect) || s.externalPlc.enabled) {
    store.flashViewportHint(t(M.stopped))
    return false
  }
  return true
}

/** The part clipboard and transient drag only carry a scene. Neither can install a controller instance. */
export function refuseMachineCopy(store: MachineStore, ids: readonly string[]): boolean {
  const s = store.getState()
  if (!s.controller || !attached(s, new Set(ids)).length) return false
  store.flashViewportHint(t(M.copy))
  return true
}

/** A clipboard from another project may name an instance that already controls equipment here. */
export function refuseMachinePaste(store: MachineStore, content: ClipboardContent): boolean {
  const s = store.getState()
  if (s.packageEdit || !s.controller) return false
  const names = new Set(s.controller.programs.filter((p) => p.machineRoot).map((p) => p.name.toUpperCase()))
  if (!names.size) return false
  try {
    const tags = machineTagNames(content.parts, content.packages)
    if (!tags.some((tag) => tag.includes('.') && names.has(tag.split('.')[0]!.toUpperCase()))) return false
    store.flashViewportHint(t(M.copy))
  } catch (e) {
    store.flashViewportHint(e instanceof Error ? e.message : String(e))
  }
  return true
}

/** A second program instance removes the first one's bare aliases. Ask the same worker the Inspector uses. */
export async function aliasesBeforeDuplicate(s: EditorState, tags = machineTagNames(s.scene.parts)) {
  const { factsForEdit } = await import('../program/programWorkerClient')
  const { machineAliases } = await import('../../plc/programSurface')
  const { facts } = await factsForEdit({
    source: s.stProgram, controller: s.controller, scanMs: s.stScanMs, compose: true, tags: {}, defaultName: s.externalPlc.mainName,
    simulated: s.externalPlc.controllers.filter((p) => p.runsOn === 'app').map((p) => p.name),
  })
  if (!facts.main?.surface) throw new Error(t(M.aliases))
  return machineAliases(facts.main.surface, tags)
}

function needsAliases(table: Controller, tags: string[]) {
  const namedTasks = new Set((table.tasks ?? []).filter((task) => task.plc).map((task) => task.name.toUpperCase()))
  const main = table.programs.filter((p) => !p.plc && !namedTasks.has(p.task?.toUpperCase() ?? ''))
  return main.length === 1 && tags.some((tag) => /^[a-z_]\w*(?:\[-?\d+\](?:\.[a-z_]\w*)*)?$/i.test(tag))
}

async function duplicate(store: MachineStore, s: EditorState, table: Controller, ids: Set<string>, machines: Attached[]) {
  let line = s.scene.parts
  const tags = machineTagNames(line)
  if (needsAliases(table, tags)) {
    const aliases = await aliasesBeforeDuplicate(s, tags)
    const now = store.getState()
    if (!editable(store)) return
    if (now.scene !== s.scene || now.controller !== table || now.stProgram !== s.stProgram || now.selectedIds !== s.selectedIds) {
      throw new Error(t(M.changed))
    }
    line = wireMachine(line, aliases)
  }

  const source = line.filter((p) => ids.has(p.id))
  const clones = cloneMachineSelection(source, line)
  const byOriginal = new Map(source.map((p, i) => [p.id, clones[i]!]))
  const controller = copyInstances(table, tags, source, machines, byOriginal, reservedPlcs(s))
  const scene = { ...s.scene, parts: [...line, ...byOriginal.values()] }
  store.commitProgram(t(M.duplicate), { controller }, { scene })
  store.setState({ selectedIds: s.selectedIds.map((id) => byOriginal.get(id)!.id) })
}

function copyInstances(
  table: Controller, tags: string[], source: PartInstance[], machines: Attached[], byOriginal: Map<string, PartInstance>,
  reserved: readonly string[],
) {
  const schedule = machineSchedule(table, machines)
  const errors = machineTargetErrors(schedule, source)
  if (errors.length) throw new Error(errors.join('\n'))
  // A selection of separate machines starts disconnected. Copy internal links only
  // when duplicating their common container. Preserve loose legacy line wiring.
  const roots = source.filter((p) => !p.parent || !byOriginal.has(p.parent))
  const group = roots.length === 1 && roots[0]!.type === 'group' && machines.length >= 2
  if (!group) {
    delete schedule.connections
    // Separate selections still bring their PLCs' own standalone I/O.
    const byName = new Map(machines.map((m) => [m.name.toUpperCase(), m.machinePlc]))
    const owner = (tag: string) => controllerOf(tag) ?? byName.get(tag.split('.')[0]!.toUpperCase())
    schedule.links = schedule.links?.filter((l) => !l.connection && (controllerOf(l.from) || controllerOf(l.to)) && owner(l.from) === owner(l.to))
  } else if (machines.every((p) => p.machinePlc === undefined)) {
    schedule.links = schedule.links?.filter((l) => l.connection)
  }
  const next = placeMachineSchedule(table, schedule, tags, (id) => byOriginal.get(id)!.id, 'duplicate', reserved)
  const devices = new Set(schedule.devices?.map((d) => d.name.toUpperCase()))
  const wireCopies = (branch: string[], machine: Attached) => {
    const parts = branch.map((id) => byOriginal.get(id)!)
    const wires = new Map<string, string>()
    for (const tag of machineTagNames(parts)) {
      const dot = tag.indexOf('.')
      const device = controllerOf(tag)
      const name = tag.slice(0, dot).toUpperCase()
      const known = device ? devices.has(device.toUpperCase())
        : dot > 0 && (group ? next.names.has(name) : name === machine.name.toUpperCase())
      if (!known) throw new Error(t(M.wiring, { tag, name: machine.name }))
      wires.set(tag, next.mapped(tag))
    }
    wireMachine(parts, wires).forEach((part, i) => byOriginal.set(branch[i]!, part))
  }
  if (group) wireCopies(source.map((p) => p.id), machines[0]!)
  else for (const machine of machines) wireCopies(subtreeIds(source, [machine.machineRoot]), machine)
  return next.table
}

/** The agent and CLI keep their explicit offsets, id suffixes and clash reports. Machine branches
 *  get the editor's independent program instances before any edit reaches the document. */
export async function planPartCopies(
  parts: PartInstance[], table: Controller | null, ids: string[], opts: DuplicateOptions,
  aliases: (tags: string[]) => Promise<ReadonlyMap<string, string>>, reserved: readonly string[] = [],
) {
  const selected = table?.programs.some((p) => p.machineRoot) ? new Set(subtreeIds(parts, ids)) : new Set<string>()
  const machines = table?.programs.filter((p): p is Attached => !!p.machineRoot && selected.has(p.machineRoot)) ?? []
  if (!table || !machines.length) return { originals: parts, controller: table, result: duplicateParts(parts, ids, opts) }
  if (opts.rename?.size || opts.tagSuffix) throw new Error(t(M.rename))
  const tags = machineTagNames(parts)
  const originals = needsAliases(table, tags) ? wireMachine(parts, await aliases(tags)) : parts
  const result = duplicateParts(originals, ids, opts)
  const source = originals.filter((p) => selected.has(p.id))
  const byOriginal = new Map(source.map((p, i) => [p.id, result.copies[i]!]))
  const controller = copyInstances(table, tags, source, machines, byOriginal, reserved)
  result.copies = [...byOriginal.values()]
  // Fresh instance prefixes cannot clash. Keep warnings for other equipment in a mixed selection.
  const params = new Map(result.copies.map((part) => [part.id, part.params as Record<string, unknown>]))
  const wired = (tag: { partId: string; key: string; tag: string }) => String(params.get(tag.partId)?.[tag.key] ?? tag.tag).trim()
  const unchanged = (tag: { partId: string; key: string; tag: string }) => wired(tag) === tag.tag
  result.shared = result.shared.filter(unchanged)
  result.clashes = result.clashes.filter((c) => unchanged(c.copy))
  for (const tag of result.tags) tag.tag = wired(tag)
  return { originals, controller, result }
}

/** A selected ancestor can carry several machines. Keep all placements and their schedule in one undo step. */
export function duplicateMachines(store: MachineStore): boolean {
  const s = store.getState()
  if (!s.controller?.programs.some((p) => p.machineRoot)) return false
  const ids = new Set(subtreeIds(s.scene.parts, s.selectedIds))
  const machines = attached(s, ids)
  if (!machines.length) return false
  if (editable(store)) {
    void duplicate(store, s, s.controller, ids, machines).catch((e) => store.flashViewportHint(e instanceof Error ? e.message : String(e)))
  }
  return true
}

/** Remove only the instances that lost their roots. Other placements can still run the same PROGRAM. */
export function deleteMachines(store: MachineStore, controller: Controller, label: string, scene: SceneJSON): void {
  if (!editable(store)) return
  store.commitProgram(label, { controller }, { scene })
  store.setState({ selectedIds: [] })
}
