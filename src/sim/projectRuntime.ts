import { AuthorError } from '../core/api/author'
import type { Controller } from '../core/controller'
import { dialectRefusal, isKnownDialect } from '../core/dialect'
import { controllerTag, partsForController } from '../core/io/controllerTag'
import { definitionsUsedBy } from '../core/parts/partPackage'
import { getPackage, registerPackage } from '../core/parts/partRegistry'
import type { ProjectJSON } from '../core/project/project'
import { sceneSettings } from '../core/scene/scenePlcs'
import { SCENE_VERSION, toSimRate, type SceneJSON } from '../core/types'
import { controllerRuns, runnableSource } from '../plc/controller'
import { LocalPlcLink, NO_WIRED_BINDINGS } from '../plc/link/plcLink'
import { moduleProgram, type PlcModule } from '../plc/moduleProgram'
import { DEFAULT_SCAN_MS } from '../plc/scanEngine'
import { StError } from '../plc/types'
import { wiredBindings } from '../plc/wiring'
import { assertMachineAssembly } from '../plc/machineInterfaces'
import { bindMachines, distributed } from '../plc/machineControllers'
import { machineParameterInputs } from '../plc/machineParameters'
import type { FixedRun } from './fixedRun'
import { PlcGroup, type PlcRun } from './plcGroup'
import type { ProjectRunSettings, ProjectWorld } from './projectPhysics'

/** Use the project's library first. Embedded scene copies only supply missing definitions. */
export function prepareScene(project: ProjectJSON) {
  const { stDialect, scene, packages } = project
  if (stDialect !== undefined && !isKnownDialect(stDialect)) throw new Error(dialectRefusal(stDialect))
  if (scene.packages?.length) {
    const own = new Set(packages?.map(p => p.id))
    for (const pkg of scene.packages) if (!own.has(pkg.id)) registerPackage(pkg, false)
  }
  for (const pkg of packages ?? []) registerPackage(pkg, true)
  return {
    scene: { version: SCENE_VERSION, parts: scene.parts, ...sceneSettings(scene) } as SceneJSON,
    hz: toSimRate(project.simHz),
  }
}

function simulatedControllers(scene: SceneJSON) {
  const plcs = scene.plcs ?? []
  return { defaultName: plcs[0]?.name, simulated: plcs.slice(1).filter((c) => c.runsOn === 'app' && c.connect).map((c) => c.name) }
}

function editError(error: unknown): unknown {
  if (!(error instanceof StError)) return error
  const { message, pos: { line, col } } = error
  return new AuthorError('invalid_edit', `program:${line}:${col}: ${message}`, undefined,
    [{ kind: 'program', message, line, column: col }])
}

/** The text an online edit sends to a run of this project. A run is bound
 * under the project's task table, and an edit has to keep that table. */
export function projectEdit(project: Pick<ProjectJSON, 'scene' | 'controller' | 'stScanMs'>, source: string): string {
  const { scene, controller, stScanMs = DEFAULT_SCAN_MS } = project
  try {
    const runs = controllerRuns(source, controller, stScanMs, simulatedControllers(scene))
    if (runs.length !== 1 || (controller && distributed(controller)))
      throw Error('An online edit needs a project with one controller')
    return runnableSource(runs[0]!.source, runs[0]!.table)
  } catch (error) { throw editError(error) }
}

/** Why a running controller declined an edit. A source that compiles
 * alone was declined for its layout, which only the engine can compare. */
export function declinedEdit(source: string): unknown {
  try { new LocalPlcLink(source) }
  catch (error) { return editError(error) }
  return new AuthorError('invalid_edit', 'The edit changes the running controller\'s I/O, tasks or existing variables, or it uses motion axes. ' +
    'Start a new run to change those.')
}

/** Bind the default program and each connected simulated controller to
 * its own parts. A headless run always executes the default program. */
export function projectControllers(scene: SceneJSON, stProgram: string, controller: Controller | undefined, defaultMs: number,
  opts?: { module?: PlcModule; kept?: Map<string, LocalPlcLink> }) {
  const runs = (stProgram.trim() !== '' || controller?.devices?.length) && !opts?.module ? controllerRuns(stProgram, controller, defaultMs, simulatedControllers(scene)) : []
  const mainRun = runs.find((r) => r.controller === null)
  const programs: PlcRun[] = []
  const links: LocalPlcLink[] = []
  const machines: { name: null; link: LocalPlcLink }[] = []
  /** the program of one controller bound to `parts`: the one a run before compiled, restarted, or compiled now */
  const linkFor = (name: string | null, source: string, parts: typeof scene.parts, instances?: string[]): LocalPlcLink => {
    const module = name === null ? opts?.module : undefined
    const key = opts?.kept ? JSON.stringify(module ? [name, 'module', module.hash] : [name, source]) : ''
    // wiredBindings excludes declared I/O. Counting the previous scene's
    // wiring as declarations would drop those connections on every other run.
    const link = opts?.kept?.get(key)?.restarted(NO_WIRED_BINDINGS) ?? new LocalPlcLink(module ? moduleProgram(module) : source)
    if (name === null && !module) assertMachineAssembly(parts, controller, link)
    const line = name === null && !module ? controller : undefined
    const wired = wiredBindings(parts, link, line?.links, line && machineParameterInputs(line))
    link.bind(wired)
    programs.push({ controller: name, source, periodSec: defaultMs / 1000, wired, ...(instances && { instances }), ...(module && { module }) })
    links.push(link)
    opts?.kept?.set(key, link)
    return link
  }
  let plc: LocalPlcLink | null
  if (mainRun && controller && distributed(controller)) {
    const line = bindMachines(mainRun, controller, scene.parts, opts?.kept)
    programs.push(...line.runs.map(run => ({ periodSec: defaultMs / 1000, ...run })))
    links.push(...line.bound)
    plc = line.bound[0]!
    for (const link of line.bound.slice(1)) machines.push({ name: null, link })
  } else {
    plc = opts?.module ? linkFor(null, '', scene.parts) : mainRun ? linkFor(null, runnableSource(mainRun.source, mainRun.table), scene.parts) : null
  }
  if (!plc) assertMachineAssembly(scene.parts, controller, null)
  const others = [...machines, ...runs.flatMap((r) => {
    if (r.controller === null) return []
    const name = r.controller
    const link = linkFor(name, runnableSource(r.source, r.table), partsForController(scene.parts, name), r.table?.programs.map(p => p.name))
    return [{ name, link }]
  })]
  // Devices gated on ctx.tagDriven need output ownership before step one.
  const driven = plc || others.length > 0
    ? [...(plc?.outputs ?? []), ...others.flatMap(o => o.link.outputs.map(t => controllerTag(o.name, t)))]
    : null
  return { programs, links, plc, others, driven }
}

/** Run an authored project without a test harness. The startup commands
 * in a recording reconstruct the same wiring without another project file. */
export function startProject<E extends FixedRun<ProjectWorld>>(
  create: (scene: SceneJSON, settings: ProjectRunSettings) => E, project: ProjectJSON, recordInputs = false,
  kept?: Map<string, LocalPlcLink>,
): E {
  if (project.module) throw Error('External controller modules require a dedicated worker')
  const { scene, hz } = prepareScene(project)
  const { programs, links, driven } = projectControllers(scene, project.stProgram ?? '', project.controller, project.stScanMs ?? DEFAULT_SCAN_MS, { kept })
  if (recordInputs) scene.packages = definitionsUsedBy(scene.parts, getPackage)
  const engine = create(scene, { hz, recordInputs })
  try {
    if (driven) {
      engine.input({ type: 'setDrivenTags', tags: driven })
      engine.attach({ type: 'runProgram', runs: programs }, new PlcGroup(programs, { links }))
    }
    return engine
  } catch (error) {
    engine.dispose()
    throw error
  }
}
