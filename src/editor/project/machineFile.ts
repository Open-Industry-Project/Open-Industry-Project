// A .oipmachine is a project archive containing one machine. This keeps part validation,
// asset hashes and the PLC source files identical to a project opened on its own.
import { validateController, type Controller, type MachineParameter, type MachinePort } from '../../core/controller'
import { defineMessages, t } from '../../core/i18n'
import { definitionsUsedBy, type PartPackage } from '../../core/parts/partPackage'
import { missingLibraryCopies, PROJECT_VERSION } from '../../core/project/project'
import { oipBytesToProject, projectToOipBytes } from '../../core/project/projectArchive'
import { descendantIds, partsById } from '../../core/scene/hierarchy'
import { machineProducts, machineTargetErrors } from '../../core/scene/machineParameters'
import { shippedAssetUrl } from '../../core/shippedAssets'
import { SCENE_VERSION, type PartInstance } from '../../core/types'
import { bakePart, prepareFolderLegacyJs } from '../parts/bakePart'
import { warmShippedAssets } from '../parts/shippedAssetCache'
import { machineSchedule, type MachineSchedule } from '../program/machineCopies'
import { FOLDER_OPTIONS } from './folderOptions'

const msg = defineMessages('machineFile', {
  root: 'A machine needs one part or group as its root, with all other parts under it.',
  definition: 'The machine is missing the definition of {id}.',
  asset: 'Embed the model or texture {asset} in {id} before sharing this machine.',
  program: 'Each attached part or group needs one PLC program instance on a periodic task. A group of machines must contain separate attached roots.',
  contents: 'Choose a machine file containing only the machine, its parts and its PLC program.',
})

export interface MachineFile {
  parts: PartInstance[]
  root: string
  library: PartPackage[]
  source: string
  type: string
  instance: string
  intervalMs: number
  ports?: MachinePort[]
  parameters?: MachineParameter[]
  controller: MachineSchedule
}

/** A portable group carries only its own machines. The container itself has no program. */
function schedule(parts: readonly PartInstance[], root: string, table: Controller, source: string): MachineSchedule {
  const errors = machineTargetErrors(table, parts)
  if (errors.length) throw new Error(errors.join('\n'))
  const byId = partsById(parts)
  const programs = table.programs
  const roots = new Set(programs.map((p) => p.machineRoot))
  if (!programs.length || (programs.length === 1 ? !roots.has(root) : roots.has(root) || byId.get(root)?.type !== 'group')) {
    throw new Error(t(msg.program))
  }
  const tasks = new Set(table.tasks.map((task) => task.name.toUpperCase()))
  if (tasks.size !== table.tasks.length || table.tasks.some((task) => task.plc) ||
      new Set(programs.map((p) => p.name.toUpperCase())).size !== programs.length) throw new Error(t(msg.program))
  for (const p of programs) {
    const part = p.machineRoot && byId.get(p.machineRoot)
    if (!part || (part.type !== 'part' && part.type !== 'group') || !p.type || !p.task || !tasks.has(p.task.toUpperCase())) {
      throw new Error(t(msg.program))
    }
    for (let id = part.parent; id; id = byId.get(id)?.parent) if (roots.has(id)) throw new Error(t(msg.program))
  }
  const own = machineSchedule(table, programs as MachineSchedule['programs'])
  if (own.devices?.length !== table.devices?.length || own.tasks.length !== table.tasks.length || own.links?.length !== table.links?.length ||
      own.connections?.length !== table.connections?.length) throw new Error(t(msg.contents))
  for (const device of own.devices ?? []) {
    const localTasks = new Set(device.tasks.map((t) => t.name.toUpperCase()))
    if (device.programs.some((p) => p.binding && (!p.task || !localTasks.has(p.task.toUpperCase())))) throw new Error(t(msg.program))
  }
  const devices = new Set(own.devices?.map((d) => d.name))
  const global = programs.some((p) => !p.machinePlc || !devices.has(p.machinePlc))
  if (global !== !!source.trim()) throw new Error(t(msg.program))
  return own
}

function rootOf(parts: readonly PartInstance[]): string {
  const root = parts.find((p) => p.parent === undefined)
  if (!root || (root.type !== 'group' && root.type !== 'part') || parts.some((p) => p.type === 'building')
    || descendantIds(parts, root.id).length !== parts.length - 1) {
    throw new Error(t(msg.root))
  }
  return root.id
}

function machineLibrary(parts: readonly PartInstance[], library: readonly PartPackage[], products: string[]): PartPackage[] {
  const byId = new Map(library.map((pkg) => [pkg.id, pkg]))
  return definitionsUsedBy(parts, (id) => {
    const pkg = byId.get(id)
    if (!pkg) throw new Error(t(msg.definition, { id }))
    for (const asset of pkg.assets ?? []) {
      if (asset.url && (!asset.sha256 || shippedAssetUrl(asset.sha256) !== asset.url)) {
        throw new Error(t(msg.asset, { id, asset: asset.id }))
      }
    }
    return pkg
  }, products)
}

export async function writeMachineFile(
  parts: readonly PartInstance[],
  library: readonly PartPackage[],
  source: string,
  type: string,
  instance: string,
  intervalMs: number,
  ports?: MachinePort[],
  parameters?: MachineParameter[],
): Promise<Uint8Array> {
  return writeMachineArchive(parts, library, source, instance, {
    tasks: [{ name: 'MainTask', intervalMs, priority: 0 }],
    programs: [{ name: instance, type, task: 'MainTask', machineRoot: rootOf(parts), ports, parameters }],
  })
}

export async function writeMachineArchive(
  parts: readonly PartInstance[], library: readonly PartPackage[], source: string, name: string, controller: Controller,
): Promise<Uint8Array> {
  const table = validateController(controller)
  if (!table.ok) throw new Error(table.errors.join('\n'))
  const own = schedule(parts, rootOf(parts), table.controller, source)
  const products = machineProducts(own)
  const packages = machineLibrary(parts, [...library, ...missingLibraryCopies(library, [parts], products)], products)
  await warmShippedAssets(packages)
  return projectToOipBytes({
    version: PROJECT_VERSION,
    name,
    scene: { version: SCENE_VERSION, parts: [...parts] },
    packages,
    ...(source.trim() ? { stProgram: source } : {}),
    stScanMs: own.tasks[0]!.intervalMs,
    controller: own,
  }, FOLDER_OPTIONS)
}

export async function readMachineFile(bytes: Uint8Array): Promise<MachineFile> {
  // Project import can fill missing definitions from the installed catalog or a legacy
  // scene snapshot. A machine must carry every definition through the sandboxed baker.
  const baked = new Set<string>()
  const result = await oipBytesToProject(bytes, {
    prepareParts: prepareFolderLegacyJs,
    bakePart(manifest, behavior) {
      const built = bakePart(manifest, behavior)
      if (built.package) baked.add((built.package as PartPackage).id)
      return built
    },
  })
  if (!result.ok) throw new Error(result.errors.join('\n'))
  if (result.repairs?.length) throw new Error(result.repairs.join('\n'))
  const { scene, controller, stProgram, packages = [], module, stDialect, tests, tutorials, comments } = result.project
  if (module || stDialect || scene.plcs || tests || tutorials || comments || scene.packages?.length) {
    throw new Error(t(msg.contents))
  }
  const root = rootOf(scene.parts)
  if (!controller) throw new Error(t(msg.program))
  const own = schedule(scene.parts, root, controller, stProgram ?? '')
  const program = own.programs[0]!
  const task = own.tasks.find((t) => t.name.toUpperCase() === program.task!.toUpperCase())!
  const library = machineLibrary(scene.parts, packages, machineProducts(own))
  if (library.length !== packages.length || library.some((pkg) => !baked.has(pkg.id))) throw new Error(t(msg.contents))
  return {
    parts: scene.parts, root, library, source: stProgram ?? '', controller: own, type: program.type!, instance: program.name,
    intervalMs: task.intervalMs, ...(program.ports ? { ports: program.ports } : {}),
    ...(program.parameters ? { parameters: program.parameters } : {}),
  }
}
