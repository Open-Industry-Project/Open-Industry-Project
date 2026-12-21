// Atomic batch authoring for the live editor (docs/agent-tools.md): apply one or more scene, snap, program or tag
// edits in a single call and a single "Agent: ..." undo step. Any failure leaves the document untouched.

import { dockDoors, editBuildingParams, perimeterSides } from '../../core/building/buildingEdit'
import { isKnownDialect } from '../../core/dialect'
import { equipmentParams, placeEquipment } from '../../core/api/equipment'
import { removeEquipment } from '../../core/api/removeEquipment'
import { uniqueSiblingName } from '../../core/parts/partDisplayName'
import { partFootprint, toWorldXZ } from '../../core/parts/partGeometry'
import { partLocalPorts } from '../../core/parts/partPorts'
import { getPackage } from '../../core/parts/partRegistry'
import type { PartPackage } from '../../core/parts/partPackage'
import { carryStand } from '../../core/parts/partStand'
import { defaultBuilding, nextId } from '../../core/scene/scene'
import { subtreeIds } from '../../core/scene/hierarchy'
import { commitSnap, snapAttaches } from '../../core/snap/snapCommit'
import { joinPort } from '../../core/snap/snapConveyor'
import { findSnap } from '../../core/snap/snapFeatures'
import type { Controller } from '../../core/controller'
import type { BuildingPart, PartInstance, SceneJSON, SdkPart } from '../../core/types'
import { unchanged } from '../program/machines'
import { planTagRename, testsNamingTag } from '../program/tagRename'
import { aliasesBeforeDuplicate, planPartCopies } from '../store/storeMachines'
import { applyProgramText, programReport } from './programTools'
import {
  AGENT_LABEL,
  AgentToolError,
  assertEditable,
  assertTextRuns,
  findPart,
  optBool,
  optNum,
  optObj,
  optStr,
  optVec3,
  round,
  str,
  strList,
  type AgentTool,
  type AgentToolContext,
} from './toolKit'

function checkedParams(pkg: PartPackage, patch: Record<string, unknown>) {
  try {
    return equipmentParams(pkg, patch)
  } catch (e) {
    throw new AgentToolError(e instanceof Error ? e.message : String(e))
  }
}

export function buildingParams(part: BuildingPart, patch: Record<string, unknown>): { params: BuildingPart['params']; notes: string[] } {
  const notes: string[] = []
  try {
    return { params: editBuildingParams(part, patch, notes).params, notes }
  } catch (e) {
    throw new AgentToolError((e as Error).message.replace(/^params: /, ''))
  }
}

export { dockDoors, perimeterSides }

function topCentre(part: PartInstance): [number, number, number] {
  const fp = partFootprint(part)
  const w = toWorldXZ(part, fp.cx ?? 0, fp.cz ?? 0)
  return [w.x, part.position[1] + fp.y1, w.z]
}

/**
 * Seat `part` where the editor's snap engine puts it when dropped at `position`. Refuses when nothing engages.
 */
function seat(
  parts: readonly PartInstance[],
  part: PartInstance,
  host: PartInstance | null,
  position: [number, number, number],
  rotationY: number,
  port?: string,
): { parts: PartInstance[]; report: Record<string, unknown>; targetName: string } {
  const own = new Set(subtreeIds(parts, [part.id]))
  const others = host ? [host] : parts.filter((p) => !own.has(p.id))
  const moving = { ...part, position, rotationY } as PartInstance
  if (port !== undefined) {
    if (!host) throw new AgentToolError("'port' names a port of the host: give 'onto'")
    const names = partLocalPorts(host).map((p) => p.name)
    if (!names.includes(port)) throw new AgentToolError(`'${host.id}' has no port '${port}'${names.length ? ` (its ports: ${names.join(', ')})` : ' (it declares no ports)'}`)
  }
  const named = port !== undefined && host ? joinPort(moving, { position, rotationY }, host, port) : null
  if (port !== undefined && !named) throw new AgentToolError(`no end of '${part.id}' fits port '${port}' of '${host!.id}': only a conveyor's end joins a port, and the port's flow must take it`)
  const c = named ? { ...named, via: 'conveyor' } : findSnap(moving, { position, rotationY }, others)
  if (!c) {
    const turn = [1, 2, 3].map((k) => rotationY + (k * Math.PI) / 2).find((r) => findSnap({ ...moving, rotationY: r } as PartInstance, { position, rotationY: r }, others))
    const hint = turn !== undefined ? ` It would seat with rotationY ${round(turn)} (a quarter turn: the mount faces the other way).` : ' Try a drop point closer to where it should mount, or another host.'
    throw new AgentToolError(`nothing ${host ? `on '${host.id}' ` : ''}engages '${part.id}' from [${position.map(round).join(', ')}].${hint}`)
  }
  const parent = snapAttaches(parts, part.id, c) ? c.targetId : undefined
  const next = [...commitSnap(parts, part.id, c)]
  const seated = next.find((p) => p.id === part.id)!
  const target = parts.find((p) => p.id === c.targetId)
  return {
    parts: next,
    targetName: target?.name ?? c.targetId,
    report: {
      id: part.id,
      onto: c.targetId,
      ...(c.via ? { via: c.via } : {}),
      ...(c.join ? { join: c.join } : {}),
      position: seated.position.map(round),
      rotationY: round(seated.rotationY),
      ...(seated.rotationX ? { rotationX: round(seated.rotationX) } : {}),
      ...(seated.rotationZ ? { rotationZ: round(seated.rotationZ) } : {}),
      ...(c.face ? { face: c.face } : {}),
      ...(c.paramOverrides ? { fits: c.paramOverrides } : {}),
      ...(c.targetParamOverrides ? { hostFits: c.targetParamOverrides } : {}),
      ...(parent ? { parent } : {}),
    },
  }
}

/** Resolve a part id or `$ref` alias created earlier in the same apply_edits batch. */
function resolveRef(refs: ReadonlyMap<string, string>, raw: string): string {
  if (!raw.startsWith('$')) return raw
  const key = raw.slice(1)
  const hit = refs.get(key)
  if (!hit) throw new AgentToolError(`unknown batch ref '${raw}' (declare it with 'ref' on an earlier add edit)`)
  return hit
}

function checkKeys(opName: string, obj: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k))
  if (extra.length > 0) throw new AgentToolError(`op '${opName}' takes no argument ${extra.map((k) => `'${k}'`).join(', ')} (it takes: ${allowed.join(', ')})`)
}

const ADD_KEYS = ['op', 'ref', 'package', 'position', 'rotationY', 'rotationX', 'rotationZ', 'name', 'parent', 'params', 'onto', 'port'] as const
const UPDATE_KEYS = ['op', 'id', 'position', 'rotationY', 'rotationX', 'rotationZ', 'name', 'params', 'onto', 'near', 'port', 'snap'] as const
const DELETE_KEYS = ['op', 'ids'] as const
const DUPLICATE_KEYS = ['op', 'ids', 'offset', 'rename', 'tagSuffix'] as const
const PROGRAM_KEYS = ['op', 'source', 'pou', 'before', 'plc'] as const
const RENAME_TAG_KEYS = ['op', 'from', 'to', 'pou', 'plc'] as const

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }

export const applyEdits: AgentTool = {
  name: 'apply_edits',
  description:
    'Apply one or more scene and PLC edits atomically as a single undo step. Ops: add (optional ref for $ref in later ops, onto/port to snap), ' +
    'update (pose/name/params and optional onto/near/port/snap), delete, duplicate, set_program (whole source or pou), rename_tag. Fails cleanly with no partial commit.',
  inputSchema: {
    type: 'object',
    properties: {
      label: { type: 'string', description: 'optional short label for the undo step' },
      edits: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['op'],
          properties: {
            op: { type: 'string', enum: ['add', 'update', 'delete', 'duplicate', 'set_program', 'rename_tag'] },
            ref: { type: 'string', description: 'add: temporary alias usable as "$ref" in later ops' },
            package: { type: 'string', description: 'add: package id from get_catalog, or "building"' },
            id: { type: 'string', description: 'update: part id or "$ref"' },
            ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'delete / duplicate: part ids or "$ref"' },
            position: vec3,
            rotationY: { type: 'number' },
            rotationX: { type: 'number' },
            rotationZ: { type: 'number' },
            name: { type: 'string' },
            parent: { type: 'string' },
            params: { type: 'object' },
            onto: { type: 'string', description: 'add / update: host part id or "$ref" to snap onto' },
            near: { ...vec3, description: 'update: drop point for snapping' },
            port: { type: 'string', description: 'with onto: host port name to join a conveyor end to' },
            snap: { type: 'boolean', description: 'update: snap onto any nearby part without naming onto' },
            offset: { ...vec3, description: 'duplicate: [x, y, z] offset in metres' },
            rename: { type: 'object', description: 'duplicate: old tag -> new tag map' },
            tagSuffix: { type: 'string', description: 'duplicate: suffix for copied local tags' },
            source: { type: 'string', description: 'set_program: full PLC text or POU text (empty deletes POU)' },
            pou: { type: 'string', description: 'set_program / rename_tag: POU name' },
            before: { type: 'string', description: 'set_program: insert new POU before this POU' },
            plc: { type: 'string', description: 'set_program / rename_tag: named device PLC or "$project"' },
            from: { type: 'string', description: 'rename_tag: existing tag name' },
            to: { type: 'string', description: 'rename_tag: new tag name' },
          },
          additionalProperties: false,
        },
      },
    },
    required: ['edits'],
    additionalProperties: false,
  },
  run: async (ctx: AgentToolContext, args) => {
    const { store } = ctx
    assertEditable(store)
    const rawEdits = args.edits
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) throw new AgentToolError("'edits' must be a non-empty array of edit objects")

    const initial = store.getState()
    let scene: SceneJSON = initial.scene
    let source: string = initial.stProgram
    let controller: Controller | null = initial.controller
    let sceneChanged = false
    let programChanged = false
    let controllerChanged = false
    const removedIds = new Set<string>()
    const refs = new Map<string, string>()
    const results: Record<string, unknown>[] = []
    let singleLabel = ''

    for (let i = 0; i < rawEdits.length; i++) {
      const entry = rawEdits[i]
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new AgentToolError(`edits[${i}] must be an object`)
      }
      const edit = entry as Record<string, unknown>
      const op = str(edit, 'op')
      try {
        if (op === 'add') {
          checkKeys(op, edit, ADD_KEYS)
          const pkgId = str(edit, 'package')
          const ref = optStr(edit, 'ref')?.trim()
          if (ref !== undefined) {
            if (!ref || ref.startsWith('$')) throw new AgentToolError("'ref' must be a non-empty identifier without leading '$'")
            if (refs.has(ref)) throw new AgentToolError(`duplicate batch ref '${ref}'`)
          }
          if (pkgId === 'building') {
            const has = scene.parts.find((p) => p.type === 'building')
            if (has) throw new AgentToolError(`the scene already has a building ('${has.id}'); change it with update`)
            if (optStr(edit, 'parent') !== undefined) throw new AgentToolError('the building cannot be parented')
            if (optStr(edit, 'onto') !== undefined) throw new AgentToolError('the building is not seated on a part')
            const at = optVec3(edit, 'position')
            if (!at) throw new AgentToolError("'position' must be [x, y, z] in metres")
            const part = defaultBuilding(nextId(scene, 'building'))
            part.position = at
            part.rotationY = optNum(edit, 'rotationY') ?? 0
            const { params, notes } = buildingParams(part, optObj(edit, 'params') ?? {})
            const name = optStr(edit, 'name')?.trim()
            const placed = { ...part, params, ...(name ? { name } : {}) } as BuildingPart
            scene = { ...scene, parts: [placed, ...scene.parts] }
            sceneChanged = true
            if (ref) refs.set(ref, placed.id)
            singleLabel = 'place the building'
            results.push({ op, id: placed.id, ...(ref ? { ref } : {}), ...(notes.length > 0 ? { notes } : {}) })
          } else {
            const pkg = getPackage(pkgId)
            if (!pkg) throw new AgentToolError(`no package '${pkgId}' (get_catalog lists them)`)
            const ontoRaw = optStr(edit, 'onto')
            const ontoId = ontoRaw !== undefined ? resolveRef(refs, ontoRaw) : undefined
            const host = ontoId !== undefined ? findPart(scene, ontoId) : null
            const position = optVec3(edit, 'position') ?? (host ? topCentre(host) : undefined)
            if (!position) throw new AgentToolError("'position' must be [x, y, z] in metres (or give 'onto', a host to seat it on)")
            const params = checkedParams(pkg, optObj(edit, 'params') ?? {})
            const parentRaw = optStr(edit, 'parent')
            const parent = parentRaw !== undefined ? resolveRef(refs, parentRaw) : undefined
            if (parent !== undefined) findPart(scene, parent)
            const part = placeEquipment(scene, pkg, nextId(scene, 'part'), position, optNum(edit, 'rotationY') ?? 0, params)
            const name = optStr(edit, 'name')?.trim()
            const rx = optNum(edit, 'rotationX')
            const rz = optNum(edit, 'rotationZ')
            const placed: SdkPart = { ...part, ...(rx ? { rotationX: rx } : {}), ...(rz ? { rotationZ: rz } : {}), ...(name ? { name } : {}), ...(parent ? { parent } : {}) }
            const packages = scene.packages ?? []
            const seated = host ? seat([...scene.parts, placed], placed, host, position, placed.rotationY, optStr(edit, 'port')) : null
            scene = {
              ...scene,
              parts: seated ? seated.parts : [...scene.parts, placed],
              ...(packages.some((p) => p.id === pkg.id) ? {} : { packages: [...packages, pkg] }),
            }
            sceneChanged = true
            if (ref) refs.set(ref, placed.id)
            singleLabel = `place ${pkg.name}${seated ? ` on ${seated.targetName}` : ''}`
            results.push({ op, ...(seated ? seated.report : { id: placed.id }), ...(ref ? { ref } : {}) })
          }
        } else if (op === 'update') {
          checkKeys(op, edit, UPDATE_KEYS)
          const targetId = resolveRef(refs, str(edit, 'id'))
          let part = findPart(scene, targetId)
          const position = optVec3(edit, 'position')
          const rotationY = optNum(edit, 'rotationY')
          const rotationX = optNum(edit, 'rotationX')
          const rotationZ = optNum(edit, 'rotationZ')
          const patch = optObj(edit, 'params')
          let params: Record<string, unknown> | undefined
          const notes: string[] = []
          if (patch && part.type === 'building') {
            const r = buildingParams(part as BuildingPart, patch)
            params = { ...r.params }
            notes.push(...r.notes)
          } else if (patch) {
            if (part.type !== 'part') throw new AgentToolError(`'${part.id}' is a ${part.type}, which has no package params`)
            const pkg = getPackage((part as SdkPart).packageId)
            if (!pkg) throw new AgentToolError(`the package of '${part.id}' is not loaded`)
            params = checkedParams(pkg, patch)
          }
          const typed = optStr(edit, 'name')?.trim()
          const name = typed === undefined || typed === (part.name ?? '') ? undefined : typed === '' ? '' : uniqueSiblingName(scene.parts, part.parent, typed, part.id)
          if (position || rotationY !== undefined || rotationX !== undefined || rotationZ !== undefined || params || name !== undefined) {
            let next = {
              ...part,
              ...(position ? { position } : {}),
              ...(rotationY !== undefined ? { rotationY } : {}),
              ...(rotationX !== undefined ? { rotationX } : {}),
              ...(rotationZ !== undefined ? { rotationZ } : {}),
              ...(params ? { params: part.type === 'building' ? params : { ...(part as SdkPart).params, ...params } } : {}),
              ...(name ? { name } : {}),
            } as PartInstance
            if (name === '') delete next.name
            if (position) next = carryStand(next, position[1] - part.position[1], params)
            if (next.rotationX === 0) delete next.rotationX
            if (next.rotationZ === 0) delete next.rotationZ
            scene = { ...scene, parts: scene.parts.map((p) => (p.id === part.id ? next : p)) }
            part = next
            sceneChanged = true
          }
          const ontoRaw = optStr(edit, 'onto')
          const near = optVec3(edit, 'near')
          const port = optStr(edit, 'port')
          const doSnap = optBool(edit, 'snap') === true || ontoRaw !== undefined || near !== undefined || port !== undefined
          if (doSnap) {
            const ontoId = ontoRaw !== undefined ? resolveRef(refs, ontoRaw) : undefined
            const host = ontoId !== undefined ? findPart(scene, ontoId) : null
            if (host?.id === part.id) throw new AgentToolError('a part cannot snap onto itself')
            const dropAt = near ?? (host ? topCentre(host) : part.position)
            const yaw = rotationY ?? part.rotationY
            const seated = seat(scene.parts, part, host, dropAt, yaw, port)
            scene = { ...scene, parts: seated.parts }
            sceneChanged = true
            singleLabel = `snap ${part.name ?? part.id} onto ${seated.targetName}`
            results.push({ op, ...seated.report, ...(notes.length > 0 ? { notes } : {}) })
          } else {
            singleLabel = `edit ${part.name ?? part.id}`
            results.push({ op, id: part.id, name: part.name ?? null, ...(notes.length > 0 ? { notes } : {}) })
          }
        } else if (op === 'delete') {
          checkKeys(op, edit, DELETE_KEYS)
          const ids = strList(edit, 'ids').map((id) => resolveRef(refs, id))
          for (const id of ids) findPart(scene, id)
          const beforeCtrl = controller
          const { removed, scene: next, controller: nextCtrl } = removeEquipment(scene, ids, beforeCtrl)
          if (nextCtrl !== beforeCtrl && store.getState().running) {
            throw new AgentToolError('Stop the simulation before deleting a machine or port anchor.')
          }
          scene = next
          sceneChanged = true
          if (nextCtrl !== beforeCtrl) {
            controller = nextCtrl
            controllerChanged = true
          }
          for (const id of removed) removedIds.add(id)
          singleLabel = `delete ${removed.size === 1 ? 'part' : `${removed.size} parts`}`
          results.push({ op, deleted: [...removed] })
        } else if (op === 'duplicate') {
          checkKeys(op, edit, DUPLICATE_KEYS)
          const ids = strList(edit, 'ids').map((id) => resolveRef(refs, id))
          const offset = optVec3(edit, 'offset')
          if (!offset) throw new AgentToolError("'offset' must be [x, y, z] in metres")
          const rename = new Map<string, string>()
          for (const [from, to] of Object.entries(optObj(edit, 'rename') ?? {})) {
            if (typeof to !== 'string' || to.trim() === '') throw new AgentToolError(`rename '${from}' needs a tag name to rename it to`)
            rename.set(from, to.trim())
          }
          const draftState = { ...initial, scene, stProgram: source, controller }
          let plan
          try {
            plan = await planPartCopies(
              scene.parts,
              initial.packageEdit ? null : controller,
              ids,
              { offset, rename, tagSuffix: optStr(edit, 'tagSuffix') },
              (tags) => aliasesBeforeDuplicate(draftState, tags),
              scene.plcs?.map((c) => c.name),
            )
          } catch (e) {
            throw new AgentToolError(e instanceof Error ? e.message : String(e))
          }
          const r = plan.result
          scene = { ...scene, parts: [...plan.originals, ...r.copies] }
          sceneChanged = true
          if (plan.controller && plan.controller !== controller) {
            controller = plan.controller
            controllerChanged = true
          }
          singleLabel = `duplicate ${r.copies.length === 1 ? 'part' : `${r.copies.length} parts`}`
          results.push({
            op,
            copies: Object.fromEntries(r.idMap),
            tags: r.tags.map((t) => ({ part: t.partId, param: t.key, tag: t.tag, from: t.from, ...(t.length && { length: t.length }) })),
            ...(r.clashes.length > 0 ? { clashes: r.clashes.map((c) => `${c.copy.partId}.${c.copy.key} writes ${c.copy.tag}, which ${c.writers.map((w) => w.partId).join(', ')} also write${c.writers.length === 1 ? 's' : ''}`) } : {}),
            ...(r.shared.length > 0 ? { shared: r.shared.map((t) => `${t.partId}.${t.key} reads ${t.tag}, as its original does`) } : {}),
            ...(r.warnings.length > 0 ? { warnings: r.warnings } : {}),
          })
        } else if (op === 'set_program') {
          checkKeys(op, edit, PROGRAM_KEYS)
          assertTextRuns(store)
          const applied = applyProgramText(store.getState().stDialect, store.getState().running, source, controller, edit)
          if (applied.source !== source) {
            source = applied.source
            programChanged = true
          }
          if (applied.controller !== controller) {
            controller = applied.controller
            controllerChanged = true
          }
          singleLabel = applied.label
          results.push({ op, ...(applied.pous ? { pous: applied.pous } : {}), ...(applied.plc ? { plc: applied.plc } : {}) })
        } else if (op === 'rename_tag') {
          checkKeys(op, edit, RENAME_TAG_KEYS)
          assertTextRuns(store)
          const from = str(edit, 'from')
          const to = str(edit, 'to').trim()
          if (!isKnownDialect(initial.stDialect)) throw new AgentToolError('this program is in a dialect this version does not run, so its tags cannot be renamed')
          const plan = planTagRename(scene, source, controller, initial.stScanMs, optStr(edit, 'pou') ?? '', from, to, optStr(edit, 'plc'))
          if (plan.error !== null) throw new AgentToolError(plan.error)
          source = plan.source
          programChanged = true
          if (plan.controller !== controller) {
            controller = plan.controller
            controllerChanged = true
          }
          if (plan.scene) {
            scene = plan.scene
            sceneChanged = true
          }
          const stale = testsNamingTag(store.snapshotProject().tests ?? [], plan.oldNames)
          singleLabel = `rename ${from} to ${to}`
          results.push({
            op,
            from,
            to,
            rewiredParts: plan.parts,
            ...(stale.length > 0 ? { warnings: [`these kept tests still name ${from} and will fail until updated (manage_test): ${stale.join(', ')}`] } : {}),
          })
        } else {
          throw new AgentToolError(`unknown edit op '${op}' (choose add, update, delete, duplicate, set_program or rename_tag)`)
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        throw new AgentToolError(rawEdits.length === 1 ? msg : `edits[${i}] (${op}): ${msg}`)
      }
    }

    // Reject if the editor changed concurrently while an async edit (duplicate) ran.
    unchanged(store, initial)
    const customLabel = optStr(args, 'label')?.trim()
    const label = `${AGENT_LABEL}: ${customLabel || (rawEdits.length === 1 ? singleLabel : `apply ${rawEdits.length} edits`)}`
    if (programChanged || controllerChanged) {
      store.commitProgram(
        label,
        { ...(programChanged ? { source } : {}), ...(controllerChanged ? { controller } : {}) },
        sceneChanged ? { scene } : undefined,
      )
    } else if (sceneChanged) {
      store.commit(label, scene)
    }
    if (removedIds.size > 0) {
      const s = store.getState()
      if (s.selectedIds.some((id) => removedIds.has(id))) store.selectMany(s.selectedIds.filter((id) => !removedIds.has(id)))
    }
    const progProblems = programChanged ? await programReport(ctx, source) : undefined
    return {
      applied: results.length,
      results,
      ...(refs.size > 0 ? { refs: Object.fromEntries(refs) } : {}),
      ...(progProblems ? { problems: progProblems } : {}),
    }
  },
}
