import { validateController, type Controller } from '../controller'
import { isKnownDialect } from '../dialect'
import { editPartPose } from '../parts/partEdit'
import type { PackageManifest, PartPackage } from '../parts/partPackage'
import { getPackage, registerPackage, withProjectPackages } from '../parts/partRegistry'
import { productFindings } from '../parts/productCheck'
import { emptyProject, missingLibraryCopies, serializeProject, validateProject, type ProjectJSON } from '../project/project'
import { validateTestSpec, type TestSpec } from '../project/projectTest'
import { sanitizeParents } from '../scene/hierarchy'
import { machineProducts, machineTargetErrors } from '../scene/machineParameters'
import { normalizePart, storedProgram } from '../scene/scene'
import { validateScenePlcs, type ScenePlc } from '../scene/scenePlcs'
import { toSimRate, type PartInstance } from '../types'
import { equipmentParams, placeEquipment } from './equipment'
import { removeEquipment } from './removeEquipment'

interface Placement {
  id: string
  /** World metres, Y up. */
  position?: [number, number, number]
  /** Yaw in radians. */
  rotation?: number
  params?: Record<string, unknown>
}

export interface AssignIoOptions {
  csv?: string
  poll?: [number, number]
}

export type ProjectEdit =
  | ({ op: 'add'; packageId: string; name?: string; parent?: string } & Placement)
  | ({ op: 'update' } & Placement)
  | { op: 'remove'; ids: string[] }
  | { op: 'define'; manifest: PackageManifest; behavior: string }
  | { op: 'program'; source: string; scanMs?: number; controller?: Controller | null }
  | ({ op: 'assignIo' } & AssignIoOptions)
  | { op: 'tests'; tests: TestSpec[] }
  | { op: 'settings'; name?: string; simHz?: number; plcs?: ScenePlc[] }

export interface IoReport {
  headline: string
  assigned: { name: string; address: string; parts: number }[]
  skipped: { name: string; reason: string }[]
}

export interface ProjectDiagnostic {
  kind: 'machine' | 'product' | 'package' | 'binding' | 'program' | 'sandbox'
  message: string
  partId?: string
  packageId?: string
  param?: string
  code?: string
  line?: number
  column?: number
}

/** Host-owned compilers. All writes to the project stay in the draft. */
export interface ProjectServices {
  define(manifest: PackageManifest, behavior: string): PartPackage
  assignIo(project: ProjectJSON, options: AssignIoOptions): { source: string; scene: ProjectJSON['scene'] | null; report: IoReport }
  validate(project: ProjectJSON): ProjectDiagnostic[]
}

type ErrorCode = 'invalid_project' | 'invalid_edit' | 'revision_conflict' | 'unknown_draft' | 'validation_failed'

export class AuthorError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly index?: number, readonly diagnostics?: readonly ProjectDiagnostic[]) {
    super(message)
  }
}

/** Copy only incoming data. Frozen objects reachable from a previous
 * revision can then be shared, including the project's complete library. */
function copyData<T>(value: T): T {
  if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Expected a finite number')
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') throw Error('Expected JSON data')
    return value
  }
  if (Array.isArray(value)) return Array.from(value, copyData) as T
  const entries = Object.entries(value)
  return Object.fromEntries(entries.map(([key, item]) => [key, copyData(item)])) as T
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

function load(data: unknown) {
  const result = validateProject(data)
  if (!result.ok) throw new AuthorError('invalid_project', result.errors.join('\n'))
  if (result.splitOff?.length) throw new AuthorError('invalid_project', 'Split this multi-scene document before editing.')
  const project = copyData(result.project)
  // An embedding without a built-in catalog can still open self-contained
  // legacy documents. In that case validateProject retains the scene copies.
  if (project.scene.packages) {
    const library = new Map([...project.scene.packages, ...(project.packages ?? [])].map(pkg => [pkg.id, pkg]))
    project.packages = [...library.values()]
    delete project.scene.packages
  }
  return { project: freeze(project), repairs: Object.freeze(result.repairs ?? []) }
}

function text(value: unknown, key: string) {
  if (typeof value !== 'string' || !value.trim()) throw Error(key + ' must be a non-empty string')
}

const keys: Record<ProjectEdit['op'], string[]> = {
  add: ['id', 'packageId', 'name', 'parent', 'position', 'rotation', 'params'],
  update: ['id', 'position', 'rotation', 'params'],
  remove: ['ids'],
  define: ['manifest', 'behavior'],
  program: ['source', 'scanMs', 'controller'],
  assignIo: ['csv', 'poll'],
  tests: ['tests'],
  settings: ['name', 'simHz', 'plcs'],
}

function requireTextProgram(project: ProjectJSON) {
  if (project.module) throw Error('The project runs a compiled module in place of the program text')
  if (!isKnownDialect(project.stDialect)) throw Error('This program is in an unsupported dialect')
}

function checkPlacement(edit: Placement) {
  text(edit.id, 'id')
  const { position, rotation, params } = edit
  if (position !== undefined && (!Array.isArray(position) || position.length !== 3 || !position.every(Number.isFinite))) throw Error('position must be [x, y, z] in metres')
  if (rotation !== undefined && !Number.isFinite(rotation)) throw Error('rotation must be a finite yaw in radians')
  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) throw Error('params must be an object')
}

function checkedPackage(id: string) {
  const pkg = getPackage(id)
  if (!pkg) throw Error('Unknown package "' + id + '"')
  return pkg
}

/** Index placements once per bulk edit. Appending a factory or changing
 * a batch of tag parameters needs only one new array of part references. */
function apply(base: ProjectJSON, edits: readonly ProjectEdit[], services: ProjectServices) {
  const project = { ...base }
  const reports: IoReport[] = []
  let index: Map<string, number> | undefined
  const positions = () => index ??= new Map(project.scene.parts.map((p, i) => [p.id, i]))
  function writableParts() {
    if (project.scene.parts === base.scene.parts) project.scene = { ...project.scene, parts: base.scene.parts.slice() }
    return project.scene.parts
  }
  const redefined = new Set<string>()
  let checkParents = false
  for (const [i, raw] of edits.entries()) {
    try {
      const edit = copyData(raw)
      if (!edit || typeof edit.op !== 'string' || !Object.hasOwn(keys, edit.op)) throw Error('Unknown edit operation')
      const extra = Object.keys(edit).find(k => k !== 'op' && !keys[edit.op].includes(k))
      if (extra) throw Error('Unknown field "' + extra + '" for ' + edit.op)
      switch (edit.op) {
        case 'add': {
          checkPlacement(edit)
          text(edit.packageId, 'packageId')
          if (positions().has(edit.id)) throw Error('Duplicate part id "' + edit.id + '"')
          if (edit.name !== undefined) text(edit.name, 'name')
          if (edit.parent !== undefined) text(edit.parent, 'parent')
          const pkg = checkedPackage(edit.packageId)
          const params = equipmentParams(pkg, edit.params ?? {})
          const part = placeEquipment(project.scene, pkg, edit.id, edit.position ?? [0, 0, 0], edit.rotation ?? 0, params)
          if (edit.parent) {
            part.parent = edit.parent
            checkParents = true
          }
          if (edit.name) part.name = edit.name
          positions().set(edit.id, writableParts().push(normalizePart(part, { rejectRepairs: true })) - 1)
          break
        }
        case 'update': {
          checkPlacement(edit)
          const at = positions().get(edit.id)
          if (at === undefined) throw Error('Unknown part "' + edit.id + '"')
          if (edit.position || edit.rotation !== undefined) {
            const { parts } = editPartPose(project.scene.parts, edit.id, { at: edit.position, rotationY: edit.rotation })
            project.scene = { ...project.scene, parts }
          } else if (!edit.params) throw Error('Supply position, rotation or params')
          if (edit.params) {
            const part = project.scene.parts[at]!
            if (part.type !== 'part') throw Error('Only package instances have equipment parameters')
            const params = equipmentParams(checkedPackage(part.packageId), edit.params)
            writableParts()[at] = normalizePart({ ...part, params: { ...part.params, ...params } }, { rejectRepairs: true })
          }
          break
        }
        case 'remove': {
          if (!Array.isArray(edit.ids) || !edit.ids.length) throw Error('ids must be a non-empty array')
          for (const id of edit.ids) if (!positions().has(id)) throw Error('Unknown part "' + id + '"')
          const removal = removeEquipment(project.scene, edit.ids, project.controller)
          project.scene = removal.scene
          if (removal.controller) project.controller = removal.controller
          index = undefined
          break
        }
        case 'define': {
          text(edit.behavior, 'behavior')
          const pkg = services.define(edit.manifest, edit.behavior)
          const library = new Map(project.packages?.map(p => [p.id, p]))
          library.set(pkg.id, pkg)
          project.packages = [...library.values()]
          redefined.add(pkg.id)
          registerPackage(pkg, true)
          break
        }
        case 'program': {
          requireTextProgram(project)
          if (typeof edit.source !== 'string') throw Error('source must be a string')
          if (edit.scanMs !== undefined && (!Number.isInteger(edit.scanMs) || edit.scanMs < 1 || edit.scanMs > 1000)) throw Error('scanMs must be a whole number from 1 to 1000')
          if (edit.controller === null) delete project.controller
          else if (edit.controller !== undefined) {
            const result = validateController(edit.controller)
            if (!result.ok) throw Error(result.errors.join('\n'))
            project.controller = result.controller
          }
          if (!edit.source && !project.controller?.devices?.length && (project.controller || edit.scanMs !== undefined)) throw Error('A controller table or scan time requires a program')
          const program = storedProgram(edit.source, edit.scanMs ?? project.stScanMs, project.controller)
          delete project.stProgram
          delete project.stScanMs
          Object.assign(project, program)
          break
        }
        case 'assignIo': {
          requireTextProgram(project)
          if (!project.stProgram) throw Error('I/O assignment requires a program')
          if (edit.csv !== undefined && typeof edit.csv !== 'string') throw Error('csv must be a string')
          if (edit.poll !== undefined && (!Array.isArray(edit.poll) || edit.poll.length !== 2 ||
            !edit.poll.every(n => Number.isInteger(n) && n >= 0 && n <= 65535))) throw Error('poll needs two register numbers from 0 to 65535')
          const result = services.assignIo(project, edit)
          project.stProgram = result.source
          if (result.scene) project.scene = result.scene
          reports.push(result.report)
          break
        }
        case 'tests':
          if (!Array.isArray(edit.tests)) throw Error('tests must be an array')
          project.tests = edit.tests.map((test, j) => {
            const result = validateTestSpec(test)
            if (!result.ok) throw Error('tests[' + j + ']: ' + result.errors.join('\n'))
            return result.spec
          })
          break
        case 'settings':
          if (edit.name === undefined && edit.simHz === undefined && edit.plcs === undefined) throw Error('Supply name, simHz or plcs')
          if (edit.name !== undefined) {
            text(edit.name, 'name')
            project.name = edit.name
          }
          if (edit.simHz !== undefined) {
            if (toSimRate(edit.simHz) !== edit.simHz) throw Error('Invalid simulation rate')
            project.simHz = edit.simHz
          }
          if (edit.plcs !== undefined) {
            const repairs: string[] = []
            const plcs = validateScenePlcs(edit.plcs, repairs)
            if (repairs.length) throw Error(repairs.join('\n'))
            for (const [j, plc] of edit.plcs.entries()) {
              if (typeof plc.connect !== 'boolean' || (plc.watch !== undefined && plc.watch !== true) ||
                Object.keys(plc).some(k => !['name', 'runsOn', 'protocol', 'connect', 'watch'].includes(k))) {
                throw Error('Invalid controller settings at plcs[' + j + ']')
              }
            }
            project.scene = { ...project.scene }
            if (plcs) project.scene.plcs = plcs
            else delete project.scene.plcs
          }
          break
      }
    } catch (e) {
      throw new AuthorError('invalid_edit', 'edits[' + i + ']: ' + (e instanceof Error ? e.message : String(e)), i,
        e instanceof AuthorError ? e.diagnostics : undefined)
    }
  }

  // A replacement may change the schema of every existing instance.
  // Check the resulting document once, retaining all unrelated placements.
  if (redefined.size) {
    const result = validateProject(project)
    if (!result.ok || result.repairs?.length) throw new AuthorError('invalid_edit', (result.ok ? result.repairs! : result.errors).join('\n'))
    const rows = result.project.scene.parts
    const parts = project.scene.parts.map((p, i) => p.type === 'part' && redefined.has(p.packageId) ? rows[i]! : p)
    if (parts.some((p, i) => p !== project.scene.parts[i])) project.scene = { ...project.scene, parts }
  } else if (checkParents) {
    const invalid = sanitizeParents(project.scene.parts).find((p, i) => p !== project.scene.parts[i])
    if (invalid) throw new AuthorError('invalid_edit', invalid.id + '.parent is missing or creates a cycle')
  }
  if (project.scene !== base.scene || redefined.size || project.controller !== base.controller) {
    // Only new rows or changed product parameters can introduce a dependency.
    const changed: PartInstance[] = []
    for (const part of project.scene.parts) {
      if (Object.isFrozen(part)) continue
      if (!Number.isFinite(part.rotationY) || !part.position.every(Number.isFinite)) throw new AuthorError('invalid_edit', 'Invalid pose for ' + part.id)
      if (!Object.isFrozen(part.params)) changed.push(part)
    }
    const library = project.packages ?? []
    const missing = missingLibraryCopies(library, [changed], machineProducts(project.controller))
    // Catalog copies still point at the host's nested fields.
    if (missing.length) project.packages = [...library, ...copyData(missing)]
  }
  return { project: freeze(project), reports }
}

interface Draft {
  base: number
  project: ProjectJSON
}

/** Readers keep stable frozen snapshots across commits. A failed bulk edit
 * never replaces the draft and a failed commit leaves it open for correction. */
export class ProjectSession {
  private readonly drafts = new Map<string, Draft>()
  private readonly validation = new WeakMap<ProjectJSON, readonly ProjectDiagnostic[]>()
  private nextId = 1
  private version = 0
  private current: ProjectJSON
  readonly repairs: readonly string[]

  constructor(data: unknown = emptyProject(), private readonly services: ProjectServices) {
    const loaded = withProjectPackages({}, () => load(data))
    this.current = loaded.project
    this.repairs = loaded.repairs
  }

  get revision() { return this.version }

  private draft(id: string) {
    const draft = this.drafts.get(id)
    if (!draft) throw new AuthorError('unknown_draft', 'Unknown draft "' + id + '"')
    return draft
  }

  private checkRevision(expected: number) {
    if (expected !== this.version) throw new AuthorError('revision_conflict', 'Expected revision ' + expected + ', current revision is ' + this.version)
  }

  read(draft?: string): ProjectJSON {
    return draft === undefined ? this.current : this.draft(draft).project
  }

  save(draft?: string): string {
    return serializeProject(this.read(draft))
  }

  begin(expectedRevision = this.version): string {
    this.checkRevision(expectedRevision)
    const id = 'd' + this.nextId++
    this.drafts.set(id, { base: this.version, project: this.current })
    return id
  }

  edit(id: string, edits: readonly ProjectEdit[]): IoReport[] {
    const draft = this.draft(id)
    if (!Array.isArray(edits) || !edits.length) throw new AuthorError('invalid_edit', 'Supply a non-empty edits array')
    const { project } = draft
    // Definitions register immediately for later placements in this batch.
    // Use a private registry in that case, even on an aborted edit.
    const scope = edits.some(e => e?.op === 'define') ? { packages: project.packages?.slice() } : project
    const result = withProjectPackages(scope, () => apply(project, edits, this.services))
    draft.project = result.project
    return result.reports
  }

  diagnostics(draft?: string): readonly ProjectDiagnostic[] {
    const project = this.read(draft)
    const cached = this.validation.get(project)
    if (cached) return cached
    const errors = withProjectPackages(project, () => [
      ...machineTargetErrors(project.controller, project.scene.parts).map(message => ({ kind: 'machine' as const, message })),
      ...productFindings(project.scene.parts).map(p => ({
        kind: 'product' as const, message: p.partId + '.' + p.key + ': ' + p.why, partId: p.partId, param: p.key,
      })),
      ...this.services.validate(project),
    ])
    this.validation.set(project, freeze(errors))
    return errors
  }

  validate(draft?: string): string[] {
    return this.diagnostics(draft).map(d => d.message)
  }

  checked(draft?: string): ProjectJSON {
    const diagnostics = this.diagnostics(draft)
    if (diagnostics.length) throw new AuthorError('validation_failed', diagnostics.map(d => d.message).join('\n'), undefined, diagnostics)
    return this.read(draft)
  }

  commit(id: string): number {
    const draft = this.draft(id)
    this.checkRevision(draft.base)
    this.current = this.checked(id)
    this.drafts.delete(id)
    return ++this.version
  }

  rollback(id: string): void {
    this.draft(id)
    this.drafts.delete(id)
  }
}
