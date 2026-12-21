// The consolidated MCP agent tool surface (docs/agent-tools.md). Every authoring tool writes through the store's own
// paths as an "Agent: ..." undo step; operating tools never mutate the document; READ_ONLY_TOOLS carries MCP's
// readOnlyHint so clients can auto-approve reads.

import { ignoredEvent } from '../../core/flow/eventRules'
import { lineGraph } from '../../core/flow/lineGraph'
import { catalogFrame } from '../../core/parts/partCatalog'
import { partDisplayNames } from '../../core/parts/partDisplayName'
import { getPackage } from '../../core/parts/partRegistry'
import { AGENT_GUIDE, projectToFolderFiles } from '../../core/project/projectFolder'
import { validateTestSpec, type TestSpec } from '../../core/project/projectTest'
import { toSimRate, type BuildingPart, type PartInstance, type SdkPart } from '../../core/types'
import { watchKeysOf } from '../../core/watchTable'
import { controllerFor, runnableSource } from '../../plc/controller'
import { LocalPlcLink } from '../../plc/link/plcLink'
import { wiredBindings } from '../../plc/wiring'
import { isKnownDialect } from '../../core/dialect'
import { watchInputText, WIDE_INPUT_HINT } from '../program/watchInput'
import { FOLDER_OPTIONS } from '../project/folderOptions'
import type { ProjectTestRun } from '../project/projectTestsRun'
import type { EditorStore } from '../store/store'
import { documentSceneOf } from '../store/storeDocument'
import { getContext, syncFolder } from './contextTools'
import { configureController, getControllers } from './controllerTools'
import { applyEdits, dockDoors, perimeterSides } from './editTools'
import { managePartLibrary, readLibraryListing } from './libraryTools'
import { machineTools } from './machineTools'
import { PARAM_PAGE_SIZE, PARAM_SELECTION, TAG_PREVIEW, parameterPage, tagPreview } from './partParams'
import { checkPart, getPartSdk, importAsset, readPartSource, savePartDefinition } from './partTools'
import { getProgram, setProgram, traceTags } from './programTools'
import { recordedStimuli, recordingTools } from './recordingTools'
import { robotPose } from './robotAgentTools'
import { readShelfListing } from './shelfTools'
import { configureEvents, controlSim, getSimulationEvents } from './simTools'
import {
  AGENT_LABEL,
  AgentImageResult,
  AgentToolError,
  agentResultText,
  agentWatchCell,
  assertEditable,
  assertTextRuns,
  catalogPackages,
  findPart,
  knownPackages,
  needController,
  optBool,
  optNum,
  optObj,
  optStr,
  optVec3,
  problems,
  round,
  str,
  strList,
  watchKeyOf,
  type AgentController,
  type AgentTool,
  type AgentToolContext,
  type JsonSchema,
} from './toolKit'
import { listTutorials, manageTutorial, showWalkthroughTool } from './tutorialTools'
import { CARGO_LIST_MAX, captureView, getCargo, undoTool } from './viewTools'

export { AGENT_LABEL, AgentImageResult, AgentToolError, agentResultText }
export type { AgentController, AgentImage, AgentShell, AgentTool, AgentToolContext, JsonSchema } from './toolKit'

const getGuide: AgentTool = {
  name: 'get_guide',
  description: 'Read the project guide derived from the open project: units, wired tags, placed parts, ST rules, test spec schema and tool workflow. Read this first.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ({ store }) => projectGuide(store),
}

/** The guide for the open project, as get_guide gives it. The Add to Project dialog quotes sections of it in a prompt. */
export function projectGuide(store: EditorStore): string {
  const guide = projectToFolderFiles(store.snapshotProject(), { ...FOLDER_OPTIONS, guideDoor: 'tools' }).find((f) => f.path === AGENT_GUIDE)
  return typeof guide?.contents === 'string' ? guide.contents : ''
}

const SCENE_LIST_MAX = 200

const getScene: AgentTool = {
  name: 'get_scene',
  description:
    'Inspect the open scene: list placed parts (filter by package, within, parent; max 200), pass id for one part\'s full params/declarations (or building perimeter/dock doors), or pass line=true for the material-flow graph.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'inspect one part by id (supports names/offset paging)' },
      line: { type: 'boolean', description: 'return the material-flow line graph (joins, feeds, sinks, robot picks/places, dead ends)' },
      package: { type: 'string', description: 'filter list by package id or part type' },
      within: { type: 'object', description: 'filter list to origins inside { min:[x,y,z], max:[x,y,z] } (m)' },
      parent: { type: 'string', description: 'filter list to children of one part id' },
      ...PARAM_SELECTION,
    },
    additionalProperties: false,
  },
  run: ({ store }, args) => {
    const s = store.getState()
    const id = optStr(args, 'id')
    const wantLine = optBool(args, 'line') === true
    if (id !== undefined && wantLine) throw new AgentToolError("give 'id' or 'line', not both")
    if (wantLine) return lineGraph(s.scene.parts)
    if (id !== undefined) {
      const part = findPart(s.scene, id)
      if (part.type === 'building') {
        const b = part as BuildingPart
        return { part, perimeter: perimeterSides(b.params.lengthSections, b.params.widthSections), dockDoors: dockDoors(b) }
      }
      const pkg = part.type === 'part' ? getPackage((part as SdkPart).packageId) : undefined
      return pkg ? parameterPage(pkg, args, part as SdkPart) : { part }
    }
    const pkgWanted = optStr(args, 'package')
    const parent = optStr(args, 'parent')
    const within = optObj(args, 'within')
    const min = within ? optVec3(within, 'min') : undefined
    const max = within ? optVec3(within, 'max') : undefined
    if (within && (!min || !max)) throw new AgentToolError("'within' needs min and max, each [x, y, z]")
    const kindOf = (p: PartInstance): string => (p.type === 'part' ? (p as SdkPart).packageId : p.type)
    const matched = s.scene.parts.filter(
      (p) =>
        (pkgWanted === undefined || kindOf(p) === pkgWanted) &&
        (parent === undefined || p.parent === parent) &&
        (!min || !max || p.position.every((v, k) => v >= min[k]! && v <= max[k]!)),
    )
    const shown = matched.slice(0, SCENE_LIST_MAX)
    const labels = partDisplayNames(s.scene.parts)
    const byPackage: Record<string, number> = {}
    if (shown.length < matched.length) for (const p of matched) byPackage[kindOf(p)] = (byPackage[kindOf(p)] ?? 0) + 1
    return {
      project: s.projectName,
      running: s.running,
      ...(matched.length < s.scene.parts.length ? { sceneParts: s.scene.parts.length } : {}),
      parts: shown.map((p) => {
        const pkg = p.type === 'part' ? getPackage((p as SdkPart).packageId) : undefined
        return {
          id: p.id,
          ...(p.name?.trim() ? { name: p.name } : { label: labels.get(p.id) }),
          ...(p.type === 'part' ? { package: (p as SdkPart).packageId } : { type: p.type }),
          position: p.position.map(round),
          rotationY: round(p.rotationY),
          ...(p.rotationX ? { rotationX: round(p.rotationX) } : {}),
          ...(p.rotationZ ? { rotationZ: round(p.rotationZ) } : {}),
          ...(p.parent ? { parent: p.parent } : {}),
          ...(pkg ? tagPreview(pkg, p as SdkPart) : {}),
        }
      }),
      ...(shown.length < matched.length ? { omitted: matched.length - shown.length, byPackage } : {}),
    }
  },
}

const getCatalog: AgentTool = {
  name: 'get_catalog',
  description:
    `Browse or inspect part packages. No id: list placeable packages (optional query, previews ${TAG_PREVIEW} tags). ` +
    `With id: read param declarations (pages of ${PARAM_PAGE_SIZE}) and part-local frame, or pass source="auto"|"outline"|"manifest"|"behavior"|"all" (with optional lines) to inspect its definition. ` +
    'Pass external="library"|"shelf"|"all" to list external part libraries and desktop shelf.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'filter catalog list by id, name or category' },
      id: { type: 'string', description: 'package id to inspect' },
      source: { type: 'string', enum: ['auto', 'outline', 'manifest', 'behavior', 'all'], description: 'with id: read definition manifest/behavior instead of catalog summary' },
      lines: { type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 2, maxItems: 2, description: 'with source="behavior": [from, to] 1-based line range' },
      external: { type: 'string', enum: ['library', 'shelf', 'all'], description: 'list external part libraries and/or desktop parts shelf' },
      ...PARAM_SELECTION,
    },
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const ext = optStr(args, 'external')
    const id = optStr(args, 'id')
    if (ext !== undefined) {
      if (id !== undefined) throw new AgentToolError("give 'external' or 'id', not both")
      if (ext === 'library') return readLibraryListing(ctx)
      if (ext === 'shelf') return readShelfListing(ctx)
      if (ext === 'all') {
        const [library, shelf] = await Promise.all([
          readLibraryListing(ctx),
          readShelfListing(ctx).catch((e) => ({ error: e instanceof Error ? e.message : String(e) })),
        ])
        return { library, shelf }
      }
      throw new AgentToolError("'external' must be 'library', 'shelf' or 'all'")
    }
    if (id !== undefined) {
      const source = optStr(args, 'source')
      if (source !== undefined || args.lines !== undefined) return readPartSource(ctx, id, source, args.lines)
      const pkg = getPackage(id) ?? knownPackages(ctx.store).find((p) => p.id === id)
      if (!pkg) throw new AgentToolError(`no package '${id}' (get_catalog lists them)`)
      let frame: Record<string, unknown>
      try {
        frame = { frame: catalogFrame(pkg) }
      } catch (e) {
        frame = { frameError: e instanceof Error ? e.message : String(e) }
      }
      return {
        id: pkg.id,
        name: pkg.name,
        ...(pkg.category ? { category: pkg.category } : {}),
        ...(pkg.description ? { description: pkg.description } : {}),
        ...(pkg.attribution ? { attribution: pkg.attribution } : {}),
        ...parameterPage(pkg, args),
        ...frame,
      }
    }
    const q = optStr(args, 'query')?.toLowerCase()
    return catalogPackages(ctx.store)
      .filter((p) => !q || [p.id, p.name, p.category ?? ''].some((s) => s.toLowerCase().includes(q)))
      .map((p) => ({
        id: p.id,
        name: p.name,
        ...(p.category ? { category: p.category } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...tagPreview(p),
      }))
  },
}

const AGENT_FLOW_FACTS = 50

const getProblems: AgentTool = {
  name: 'get_problems',
  description: 'Check the open project for compile, wiring, part and layout problems, plus recent physical flowFacts and any folder sync errors/notes.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: async (ctx) => {
    const r = await problems(ctx)
    const facts = ctx.controller?.sim?.flowFacts.all() ?? []
    const { folderError, folderNote } = ctx.store.getState()
    const ignored = documentSceneOf(ctx.store.getState()).ignoredEvents
    return {
      ...(folderError ? { folderError } : {}),
      ...(folderNote ? { folderNote } : {}),
      ...(facts.length > 0
        ? {
            flowFacts: facts.slice(-AGENT_FLOW_FACTS).map((f) => ({
              kind: f.kind,
              t: f.t,
              message: f.message,
              ...(f.part ? { part: f.part } : {}),
              ...(ignoredEvent(ignored, f) ? { ignored: true } : {}),
            })),
            ...(facts.length > AGENT_FLOW_FACTS ? { flowFactsOmitted: facts.length - AGENT_FLOW_FACTS } : {}),
          }
        : {}),
      errors: r.errors,
      warnings: r.warnings,
      problems: r.problems.map((p) => ({
        severity: p.severity,
        group: p.group,
        subject: p.subject,
        message: p.message,
        ...(p.parts.length > 0 ? { parts: p.parts } : {}),
        ...(p.line !== undefined ? { line: p.line } : {}),
      })),
      ...(r.notes.length > 0 ? { notes: r.notes } : {}),
    }
  },
}

const MAX_UNNAMED_TAGS = 2000

const getTags: AgentTool = {
  name: 'get_tags',
  description: `Read live PLC Watch values (max ${MAX_UNNAMED_TAGS} without names filter), task scanTimes and active forces. Empty while stopped; use trace_tags for one-scan pulses.`,
  inputSchema: {
    type: 'object',
    properties: { names: { type: 'array', items: { type: 'string' } } },
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const controller = needController(ctx)
    const watch = controller.plcWatch
    const names = args.names === undefined ? null : strList(args, 'names')
    if (!watch) return { running: ctx.store.getState().running, tags: {} }
    const tags: Record<string, unknown> = Object.create(null)
    let tagsOmitted = 0
    const missing: string[] = []
    if (names) {
      const aliases = controller.plcAliases
      for (const k of names) {
        const cell = agentWatchCell(watch, aliases, k)
        if (cell) tags[k] = cell.value
        else missing.push(k)
      }
    } else {
      const keys = watchKeysOf(watch)
      for (const k of keys.slice(0, MAX_UNNAMED_TAGS)) tags[k] = watch[k]
      tagsOmitted = Math.max(0, keys.length - MAX_UNNAMED_TAGS)
    }
    const us = (ms: number): number => Math.round(ms * 1000) / 1000
    const scanTimes = (controller.plcScanTimes ?? []).map((s) => ({
      task: s.task,
      intervalMs: s.kind !== 'periodic' ? null : us(s.periodSec * 1000),
      scans: s.scans,
      lastMs: us(s.lastMs),
      avgMs: us(s.avgMs),
      maxMs: us(s.maxMs),
    }))
    const forces = controller.plcForces ?? {}
    return {
      running: true,
      tags,
      ...(tagsOmitted > 0 ? { tagsOmitted } : {}),
      ...(names ? { missing } : {}),
      ...(scanTimes.length > 0 ? { scanTimes } : {}),
      ...(Object.keys(forces).length > 0 ? { forces } : {}),
    }
  },
}

function applyOneTagWrite(controller: AgentController, entry: Record<string, unknown>): Record<string, unknown> {
  const mode = optStr(entry, 'mode') ?? 'once'
  if (mode === 'release') {
    const name = optStr(entry, 'name')
    controller.releasePlcForces?.(name === undefined ? undefined : watchKeyOf(controller, name))
    return { mode, ...(name !== undefined ? { name } : { all: true }), forces: controller.plcForces ?? {} }
  }
  const name = str(entry, 'name')
  const value = entry.value
  if (mode === 'force') {
    if (value !== undefined && typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string') {
      throw new AgentToolError("'value' must be a boolean, a number or a text")
    }
    if (!controller.forcePlcValue) throw new AgentToolError('forcing is not available here')
    const key = watchKeyOf(controller, name)
    const text = value === undefined ? undefined : watchInputText(controller.plcProgramWatch ?? controller.plcWatch, key, value)
    if (text === null) throw new AgentToolError(WIDE_INPUT_HINT)
    const why = controller.forcePlcValue(key, text)
    if (why) throw new AgentToolError(why)
    const around = controller.forceHolds?.(key) === false
    return {
      mode,
      name,
      forces: controller.plcForces ?? {},
      ...(around ? { note: `${name} is written before and after each scan, and the compiled program may work with another value in between` } : {}),
    }
  }
  if (mode === 'once') {
    if (typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string') {
      throw new AgentToolError("'value' must be a boolean, a number or a text")
    }
    const key = watchKeyOf(controller, name)
    const text = watchInputText(controller.plcProgramWatch ?? controller.plcWatch, key, value)
    if (text === null) throw new AgentToolError(WIDE_INPUT_HINT)
    const why = controller.writePlcValue(key, text)
    if (why) throw new AgentToolError(why)
    return { mode, name, value }
  }
  throw new AgentToolError(`unknown write_tag mode '${mode}' (choose once, force or release)`)
}

const tagWriteItem = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    value: { type: ['boolean', 'number', 'string'] },
    mode: { type: 'string', enum: ['once', 'force', 'release'] },
  },
  additionalProperties: false,
}

const writeTag: AgentTool = {
  name: 'write_tag',
  description:
    'Write once (mode="once", default), force (mode="force", omit value to hold current; survives Stop), or release forces (mode="release", omit name for all) on the running PLC. ' +
    'Pass writes[] to apply multiple writes in one call. Never edits the document.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      value: { type: ['boolean', 'number', 'string'] },
      mode: { type: 'string', enum: ['once', 'force', 'release'] },
      writes: { type: 'array', minItems: 1, items: tagWriteItem },
    },
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const controller = needController(ctx)
    if (args.writes !== undefined) {
      if (args.name !== undefined || args.value !== undefined || args.mode !== undefined) {
        throw new AgentToolError("pass either 'writes' or single-write fields (name/value/mode), not both")
      }
      if (!Array.isArray(args.writes) || args.writes.length === 0) throw new AgentToolError("'writes' must be a non-empty array")
      const results = args.writes.map((w, i) => {
        if (typeof w !== 'object' || w === null || Array.isArray(w)) throw new AgentToolError(`writes[${i}] must be an object`)
        return applyOneTagWrite(controller, w as Record<string, unknown>)
      })
      return { results, forces: controller.plcForces ?? {} }
    }
    return applyOneTagWrite(controller, args)
  },
}

function verdict(r: ProjectTestRun): Record<string, unknown> {
  if (r.error) return { name: r.name, ok: false, error: r.error }
  const facts = r.facts && r.facts.total > 0 ? { flowFacts: r.facts.summary, ...(r.facts.beforeFailure ? { factsBeforeFailure: r.facts.beforeFailure.lines } : {}) } : {}
  return {
    name: r.name,
    ok: r.ok,
    checks: r.result?.checks.map((c) => ({ ok: c.ok, detail: c.detail, ...(c.warning ? { warning: c.warning } : {}), ...(c.failedAt !== undefined ? { failedAt: c.failedAt } : {}) })),
    ...facts,
  }
}

function summary(runs: readonly ProjectTestRun[]): string {
  const checks = runs.flatMap((r) => r.result?.checks ?? [])
  const errors = runs.filter((r) => r.error).length
  const tests = `${runs.filter((r) => r.ok).length}/${runs.length} test${runs.length === 1 ? '' : 's'} pass`
  return `${tests}, ${checks.filter((c) => c.ok).length}/${checks.length} checks${errors > 0 ? `, ${errors} could not run` : ''}`
}

const TRACE_MAX_CHANGES = 200
const CARGO_TIMES_MAX = 20

function traceView(trace: ProjectTestRun['trace'], asked: readonly string[]): Record<string, unknown> {
  if (!trace) return {}
  const cut = (changes: { t: number; v: unknown }[]) =>
    changes.length <= TRACE_MAX_CHANGES ? changes : [...changes.slice(0, TRACE_MAX_CHANGES / 2), { omitted: changes.length - TRACE_MAX_CHANGES }, ...changes.slice(-TRACE_MAX_CHANGES / 2)]
  const missing = asked.filter((t) => !trace.some((x) => x.tag === t))
  return {
    trace: trace.map((t) => ({ tag: t.tag, start: t.start ?? null, changes: cut(t.changes.map((c) => ({ t: round(c.t), v: c.v }))) })),
    ...(missing.length > 0 ? { traceMissing: `never published in the run: ${missing.join(', ')}` } : {}),
  }
}

function checkedSpec(args: Record<string, unknown>): TestSpec {
  const v = validateTestSpec(optObj(args, 'spec'))
  if (!v.ok) throw new AgentToolError(`invalid test spec:\n${v.errors.map((e) => `- ${e}`).join('\n')}`)
  return v.spec
}

function cargoTimes(args: Record<string, unknown>): number[] | undefined {
  const v = args.cargo
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.length === 0 || !v.every((t) => typeof t === 'number' && Number.isFinite(t) && t >= 0)) {
    throw new AgentToolError("'cargo' must be a non-empty array of sim times in seconds, each 0 or more")
  }
  if (v.length > CARGO_TIMES_MAX) throw new AgentToolError(`'cargo' takes at most ${CARGO_TIMES_MAX} times; run the test again for more`)
  return v as number[]
}

function cargoView(r: ProjectTestRun): Record<string, unknown> {
  if (!r.cargo) return {}
  return {
    cargo: r.cargo.map((s) => ({
      at: s.at,
      t: round(s.t),
      count: s.bodies.length,
      bodies: s.bodies.slice(0, CARGO_LIST_MAX),
      ...(s.bodies.length > CARGO_LIST_MAX ? { omitted: s.bodies.length - CARGO_LIST_MAX } : {}),
    })),
    ...(r.cargoMissed && r.cargoMissed.length > 0 ? { cargoMissed: `the run ended before t=${r.cargoMissed.join(', ')}` } : {}),
  }
}

const runTest: AgentTool = {
  name: 'run_test',
  description:
    'Run deterministic headless physics+PLC tests against the open project (unsaved edits included). Omit spec to run all kept tests; pass listOnly=true to list kept specs; ' +
    'pass variants for A/B comparisons, trace for tag history, or cargo ([times]) for deterministic body pose/velocity/contact snapshots. Spec format is in get_guide.',
  inputSchema: {
    type: 'object',
    properties: {
      listOnly: { type: 'boolean', description: 'return the kept project test specs without running them' },
      spec: { type: 'object', description: '{ name?, duration, inputs?, uses?, actions?, faults?, checks, scanMs? }' },
      variants: { type: 'array', minItems: 1, items: { type: 'object' }, description: 'with spec: named variants appending events to spec' },
      trace: { type: 'array', items: { type: 'string' }, description: 'tag names to record through the run' },
      cargo: { type: 'array', items: { type: 'number' }, description: `sim times (s) to snapshot cargo (max ${CARGO_TIMES_MAX})` },
    },
    additionalProperties: false,
  },
  run: async ({ store }, args) => {
    if (optBool(args, 'listOnly') === true) return store.snapshotProject().tests ?? []
    const held = store.getState().plcModuleHeld
    if (held) throw new AgentToolError(`the compiled program "${held.name}" in this shared project has not been allowed to run here, so nothing is tested`)
    const project = store.snapshotProject()
    const trace = args.trace === undefined ? undefined : strList(args, 'trace')
    const cargo = cargoTimes(args)
    const opts = trace || cargo ? { ...(trace ? { trace } : {}), ...(cargo ? { cargo } : {}) } : undefined
    const { runProjectTests } = await import('../project/projectTestsRun')
    if (args.spec === undefined || args.variants !== undefined) {
      let tests = project.tests
      let warnings: string[] = []
      if (args.variants !== undefined) {
        if (args.spec === undefined) throw new AgentToolError("'variants' requires a base 'spec'")
        if (!Array.isArray(args.variants) || !args.variants.length) throw new AgentToolError("'variants' must be a non-empty array")
        const spec = checkedSpec(args)
        const { testVariant } = await import('../../core/project/testVariants')
        const names = new Set<string>()
        tests = args.variants.map((variant, i) => {
          try {
            const test = testVariant(spec, variant, toSimRate(project.simHz))
            if (names.has(test.name)) throw Error(`Duplicate variant name "${test.name}"`)
            names.add(test.name)
            return test
          } catch (error) {
            throw new AgentToolError(`variants[${i}]: ${error instanceof Error ? error.message : String(error)}`)
          }
        })
        warnings = unreachableInputs(store, tests.flatMap((t) => t.inputs ?? []))
      }
      if (!tests?.length) throw new AgentToolError('the project keeps no tests yet: pass a `spec`, or keep one with manage_test')
      const runs = await runProjectTests({ ...project, tests }, undefined, opts)
      return {
        ok: runs.every((r) => r.ok),
        summary: summary(runs),
        ...(warnings.length ? { warnings } : {}),
        tests: runs.map((r) => ({ ...verdict(r), ...traceView(r.trace, trace ?? []), ...cargoView(r) })),
      }
    }
    const spec = checkedSpec(args)
    const warnings = unreachableInputs(store, spec.inputs ?? [])
    const [r] = await runProjectTests({ ...project, tests: [spec] }, undefined, opts)
    if (!r) throw new AgentToolError('the test did not run')
    if (r.error) throw new AgentToolError(r.error)
    const { name: _name, ...v } = verdict(r)
    return { summary: summary([r]), ...v, ...(warnings.length > 0 ? { warnings } : {}), ...traceView(r.trace, trace ?? []), ...cargoView(r) }
  },
}

const manageTest: AgentTool = {
  name: 'manage_test',
  description:
    'Save, delete or record a project test (not an undo step). Actions: save (named spec), delete (name), from_run (convert current/last recorded run into a verified test with name + checks).',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['save', 'delete', 'from_run'] },
      spec: { type: 'object', description: 'save: named test spec' },
      name: { type: 'string', description: 'delete / from_run: test name' },
      checks: { type: 'array', minItems: 1, items: { type: 'object' }, description: 'from_run: explicit assertions' },
      duration: { type: 'number', exclusiveMinimum: 0, description: 'from_run: optional duration in seconds' },
      allowPartial: { type: 'boolean', description: 'from_run: allow saving despite unsupported interventions or cutoff' },
      replace: { type: 'boolean', description: 'from_run: overwrite an existing test of the same name' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const { store } = ctx
    assertEditable(store)
    const action = str(args, 'action')
    if (action === 'save') {
      const spec = checkedSpec(args)
      if (!spec.name) throw new AgentToolError('a kept test needs a `name` (the Tests overlay and the CLI list it by name)')
      if (!store.saveProjectTest(spec)) throw new AgentToolError("this editor cannot keep tests (it is view-only, or in a shared project of someone else's, which keeps none)")
      return { name: spec.name, tests: (store.snapshotProject().tests ?? []).map((t) => t.name ?? '(unnamed)') }
    }
    if (action === 'delete') {
      const name = str(args, 'name')
      if (!(store.snapshotProject().tests ?? []).some((t) => t.name === name)) throw new AgentToolError(`the project keeps no test named '${name}'`)
      if (!store.deleteProjectTest(name)) throw new AgentToolError("this editor cannot keep tests (it is view-only, or in a shared project of someone else's, which keeps none)")
      return { tests: (store.snapshotProject().tests ?? []).map((t) => t.name ?? '(unnamed)') }
    }
    if (action === 'from_run') {
      assertTextRuns(store)
      const name = str(args, 'name').trim()
      if (!name) throw new AgentToolError('A test needs a name')
      const duration = optNum(args, 'duration')
      const allowPartial = optBool(args, 'allowPartial')
      const existing = store.projectTests().find((t) => t.name === name)
      if (!optBool(args, 'replace') && existing) throw new AgentToolError('A test with this name already exists. Set replace to replace it.')
      if (!Array.isArray(args.checks) || !args.checks.length) throw new AgentToolError('Provide at least one explicit check')
      const sim = needController(ctx).sim
      const epoch = sim?.runEpoch
      const { uses, actions, ...report } = await recordedStimuli(ctx, duration)
      if (store.getState().simHz !== report.hz) throw new AgentToolError('The physics rate changed since recording. Restore it or record another run.')
      const spec = checkedSpec({ spec: { name, duration: report.duration, uses, actions, checks: args.checks } })
      const info = { name, ...report, uses: uses.length, actions: actions.length }
      if (!allowPartial && (report.unsupportedCount || (report.cutoff && report.duration > report.recordedUntil))) {
        return { ...info, saved: false, reason: 'Review omitted interventions or the recording cutoff. Set allowPartial to test without them.' }
      }
      const project = store.snapshotProject()
      const before = store.getState()
      const { runProjectTests } = await import('../project/projectTestsRun')
      const [result] = await runProjectTests({ ...project, tests: [spec] })
      if (!result) throw new AgentToolError('The test did not run')
      const response = { ...info, ...verdict(result) }
      if (!result.ok) return { ...response, saved: false }
      assertEditable(store)
      assertTextRuns(store)
      const now = store.getState()
      if (
        sim?.runEpoch !== epoch ||
        before.scene !== now.scene ||
        before.stProgram !== now.stProgram ||
        before.stScanMs !== now.stScanMs ||
        before.controller !== now.controller ||
        before.simHz !== now.simHz ||
        before.userPackages !== now.userPackages ||
        before.stDialect !== now.stDialect ||
        store.projectTests().find((t) => t.name === name) !== existing
      ) {
        throw new AgentToolError('The run, project or target test changed during verification. Nothing was saved.')
      }
      if (!store.saveProjectTest(spec)) throw new AgentToolError('This editor cannot keep project tests')
      return { ...response, saved: true }
    }
    throw new AgentToolError(`unknown test action '${action}'`)
  },
}

/**
 * A spec input a test cannot deliver: it names a variable of the program that is not one of its inputs.
 */
export function unreachableInputs(store: EditorStore, inputs: readonly { tag: string }[]): string[] {
  const s = store.getState()
  if (inputs.length === 0 || s.stProgram === '' || !isKnownDialect(s.stDialect)) return []
  let plc: LocalPlcLink
  try {
    const declared = new LocalPlcLink(runnableSource(s.stProgram, controllerFor(s.stProgram, s.controller, s.stScanMs)), undefined)
    plc = declared.withBindings(wiredBindings(s.scene.parts, declared, s.controller?.links))
  } catch {
    return []
  }
  const reachable = new Set(plc.inputs)
  const vars = plc.watch
  return [...new Set(inputs.map((i) => i.tag))]
    .filter((tag) => tag in vars && !reachable.has(tag))
    .map((tag) => `'${tag}' is a variable of the program but not one of its inputs, so this test's input to it is dropped. Declare it in VAR_INPUT, or wire a part's tag param to it.`)
}

/** Every editor tool, in the order a client lists them (35 tools; desktop adds list_projects and open_project). */
export const AGENT_TOOLS: readonly AgentTool[] = [
  getGuide,
  getContext,
  getProblems,
  captureView,
  getScene,
  getCatalog,
  applyEdits,
  undoTool,
  getProgram,
  setProgram,
  getControllers,
  configureController,
  ...machineTools,
  getPartSdk,
  checkPart,
  savePartDefinition,
  importAsset,
  robotPose,
  managePartLibrary,
  controlSim,
  getTags,
  writeTag,
  traceTags,
  getCargo,
  getSimulationEvents,
  configureEvents,
  ...recordingTools,
  runTest,
  manageTest,
  listTutorials,
  manageTutorial,
  showWalkthroughTool,
  syncFolder,
]

/** Tools that change nothing: MCP clients may auto-approve these via readOnlyHint. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'get_guide',
  'get_context',
  'get_problems',
  'capture_view',
  'get_scene',
  'get_catalog',
  'get_program',
  'get_controllers',
  'get_machines',
  'get_part_sdk',
  'check_part',
  'robot_pose',
  'get_tags',
  'trace_tags',
  'get_cargo',
  'get_simulation_events',
  'inspect_recording',
  'retest_run',
  'run_test',
  'list_tutorials',
  'show_walkthrough',
])

function unknownArguments(tool: AgentTool, args: Record<string, unknown>): string {
  const properties = tool.inputSchema.properties
  if (tool.inputSchema.additionalProperties !== false || typeof properties !== 'object' || properties === null) return ''
  const known = Object.keys(properties)
  const extra = Object.keys(args).filter((k) => !known.includes(k))
  if (extra.length === 0) return ''
  return `'${tool.name}' takes no argument ${extra.map((k) => `'${k}'`).join(', ')} (it takes: ${known.join(', ') || 'none'})`
}

export type AgentCallResult = { ok: true; value: unknown } | { ok: false; error: string }

export async function callAgentTool(ctx: AgentToolContext, name: string, args: unknown): Promise<AgentCallResult> {
  const tool = AGENT_TOOLS.find((t) => t.name === name)
  if (!tool) return { ok: false, error: `no tool '${name}'` }
  const a = args === undefined || args === null ? {} : args
  if (typeof a !== 'object' || Array.isArray(a)) return { ok: false, error: 'arguments must be an object' }
  const unknown = unknownArguments(tool, a as Record<string, unknown>)
  if (unknown) return { ok: false, error: unknown }
  let failed = false
  try {
    if (ctx.store.getState().packageEdit) {
      if (ctx.store.getState().running) ctx.controller?.stop()
      ctx.store.exitPartFocus()
    }
    ctx.session?.beginCall(name)
    return { ok: true, value: await tool.run(ctx, a as Record<string, unknown>) }
  } catch (e) {
    failed = true
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  } finally {
    ctx.session?.endCall(name, !failed)
  }
}

export function agentToolDefinitions(): { name: string; description: string; inputSchema: JsonSchema; annotations?: { readOnlyHint: true } }[] {
  return AGENT_TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
    ...(READ_ONLY_TOOLS.has(name) ? { annotations: { readOnlyHint: true } } : {}),
  }))
}
