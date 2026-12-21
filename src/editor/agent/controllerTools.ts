// Agent tools for controllers, task timing and hardware I/O addressing (docs/agent-tools.md).

import { isKnownDialect } from '../../core/dialect'
import { controllersUsed, isControllerName, partsNaming, spelledAs } from '../../core/io/controllerTag'
import { addTask, defaultController, plcOfProgram, setProgramTask, setTaskTiming } from '../../plc'
import { assignIo, importIoList, ioTargetFor, reportSummary } from '../../plc/sceneIo'
import { commitControllerAssignment } from '../program/assignController'
import { commitControllerEdit } from '../program/controllerCommit'
import { ioListCsv } from '../program/ioAssign'
import { plcDocument } from '../program/plcDocuments'
import { keepAddedAddress, plcsWithAdded, setRunsOnAdding } from '../store/storePlcs'
import { AGENT_LABEL, AgentToolError, assertEditable, assertTextRuns, findPart, optBool, optNum, optStr, str, strList, type AgentTool, type AgentToolContext } from './toolKit'

function controllerList(ctx: AgentToolContext): Record<string, unknown> {
  const s = ctx.store.getState()
  const canConnect = ctx.controller?.externalPlcAvailable ?? false
  const listed = s.externalPlc.controllers
  const main = s.externalPlc.mainName
  const instancesOn = (name: string | null): string[] =>
    (s.controller?.programs ?? [])
      .filter((p) => {
        if (p.machinePlc) return false
        const plc = plcOfProgram(s.controller!, p)
        return name === null ? plc === undefined || plc.toLowerCase() === main.toLowerCase() : plc?.toLowerCase() === name.toLowerCase()
      })
      .map((p) => p.name)
  const devices = s.controller?.devices ?? []
  const names = [
    ...new Set([
      ...listed.map((c) => c.name),
      ...controllersUsed(s.scene.parts).filter((n) => n.toLowerCase() !== main.toLowerCase() && !devices.some((d) => d.name === n)),
    ]),
  ]
  return {
    ...(devices.length && { devices: devices.map((d) => ({ name: d.name, tasks: d.tasks, programs: d.programs, scanMs: d.scanMs })) }),
    main: {
      name: main,
      runsOn: s.externalPlc.enabled ? 'external PLC' : 'simulator',
      ...(s.externalPlc.enabled ? { mode: s.externalPlc.mode } : {}),
      ...(s.externalPlc.enabled && s.externalPlc.watch ? { watchOnly: true } : {}),
      instances: instancesOn(null),
    },
    named: names.map((name) => {
      const c = listed.find((k) => k.name === name)
      const simulated = c?.runsOn === 'app'
      return {
        name,
        listed: c !== undefined,
        ...(c ? { runsOn: simulated ? 'simulator' : 'external PLC' } : {}),
        runsOnPlay: c?.enabled === true && (simulated || canConnect),
        ...(c && !simulated ? { mode: c.mode } : {}),
        ...(c && !simulated && c.watch ? { watchOnly: true } : {}),
        ...(simulated ? { instances: instancesOn(name) } : {}),
        parts: partsNaming(s.scene.parts, name).length,
      }
    }),
    ...(canConnect ? {} : { note: 'this surface cannot connect to a PLC, so no named controller connects on Play' }),
  }
}

export const getControllers: AgentTool = {
  name: 'get_controllers',
  description: 'List project controllers (main, named, devices), their instances and part counts. Pass ioCsv=true to also include addressed hardware I/O points as CSV.',
  inputSchema: {
    type: 'object',
    properties: { ioCsv: { type: 'boolean', description: 'include addressed I/O points as CSV' } },
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const base = controllerList(ctx)
    if (optBool(args, 'ioCsv') !== true) return base
    const s = ctx.store.getState()
    return { ...base, csv: ioListCsv(s.scene, s.stProgram, s.projectName, s.externalPlc) }
  },
}

export const configureController: AgentTool = {
  name: 'configure_controller',
  description:
    'Configure project controllers in one undo step. Actions: set_task (intervalMs/priority), assign_parts (move part tags onto a controller), ' +
    'set_runs_on (simulator or plc), run_instance (assign a PROGRAM instance to a controller/task), assign_io (assign or import CSV hardware addresses).',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['set_task', 'assign_parts', 'set_runs_on', 'run_instance', 'assign_io'] },
      task: { type: 'string', description: 'set_task / run_instance: task name' },
      plc: { type: 'string', description: 'set_task: named device PLC' },
      intervalMs: { type: 'number', description: 'set_task: scan period in ms (>= 1)' },
      priority: { type: 'number', description: 'set_task: priority (>= 0, 0 highest)' },
      ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'assign_parts: part ids' },
      controller: { type: 'string', description: 'assign_parts / run_instance: controller name (omit for default)' },
      name: { type: 'string', description: 'set_runs_on: controller name (omit for default)' },
      runsOn: { type: 'string', enum: ['simulator', 'plc'], description: 'set_runs_on: target' },
      instance: { type: 'string', description: 'run_instance: program instance name' },
      list: { type: 'string', description: 'assign_io: optional CSV text with Tag and Address columns' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  run: (ctx, args) => {
    assertEditable(ctx.store)
    const action = str(args, 'action')
    if (action === 'set_task') {
      const name = str(args, 'task')
      const intervalMs = optNum(args, 'intervalMs')
      const priority = optNum(args, 'priority')
      if (intervalMs === undefined && priority === undefined) throw new AgentToolError("give 'intervalMs', 'priority' or both")
      if (intervalMs !== undefined && intervalMs < 1) throw new AgentToolError("'intervalMs' must be 1 or more")
      if (priority !== undefined && priority < 0) throw new AgentToolError("'priority' must be 0 or more")
      const plc = optStr(args, 'plc')
      const selected = plc && plc !== '$project' ? plc : null
      if (selected && !ctx.store.getState().controller?.devices?.some((d) => d.name === selected)) throw new AgentToolError(`No PLC named "${plc}".`)
      if (selected && ctx.store.getState().running) throw new AgentToolError('Stop the line before editing a device.')
      const doc = plcDocument(ctx.store, selected)
      const s = doc.getState()
      const table = s.controller ?? defaultController(s.stProgram, s.stScanMs)
      const index = table.tasks.findIndex((t) => t.name.toUpperCase() === name.toUpperCase())
      if (index < 0) throw new AgentToolError(`no task '${name}' (the tasks are: ${table.tasks.map((t) => t.name).join(', ') || 'none'})`)
      commitControllerEdit(doc.program, setTaskTiming(table, index, { intervalMs, priority }), [], `${AGENT_LABEL}: edit task ${table.tasks[index]!.name}`)
      const now = doc.getState()
      return { scanMs: now.stScanMs, tasks: (now.controller ?? defaultController(now.stProgram, now.stScanMs)).tasks }
    }
    if (action === 'assign_parts') {
      const scene = ctx.store.getState().scene
      const ids = strList(args, 'ids')
      for (const id of ids) findPart(scene, id)
      const typed = optStr(args, 'controller')?.trim() || null
      const setup = ctx.store.getState().externalPlc
      const known = [setup.mainName, ...setup.controllers.map((c) => c.name), ...controllersUsed(scene.parts)]
      const spelled = typed === null ? null : spelledAs(typed, known)
      const controller = spelled !== null && spelled === setup.mainName ? null : spelled
      if (controller !== null && !isControllerName(controller)) {
        throw new AgentToolError(`${controller} is not a controller name: a letter or underscore, then letters, digits and underscores, at most 32`)
      }
      const result = commitControllerAssignment(ctx.store, ids, controller, `${AGENT_LABEL}: assign ${ids.length === 1 ? 'a part' : `${ids.length} parts`} to ${controller ?? 'the default controller'}`)
      return { controller: controller ?? 'main', changedTags: result.tags, changedParts: result.parts, controllers: controllerList(ctx) }
    }
    if (action === 'set_runs_on') {
      const runsOnRaw = str(args, 'runsOn')
      if (runsOnRaw !== 'simulator' && runsOnRaw !== 'plc') throw new AgentToolError("'runsOn' must be 'simulator' or 'plc'")
      const runsOn = runsOnRaw === 'simulator' ? 'app' : 'plc'
      const typed = optStr(args, 'name')?.trim() || null
      const setup = ctx.store.getState().externalPlc
      const name = typed === null ? null : spelledAs(typed, [setup.mainName, ...setup.controllers.map((c) => c.name)])
      const target = name === null || name.toLowerCase() === setup.mainName.toLowerCase() ? null : name
      if (target !== null && !isControllerName(target)) {
        throw new AgentToolError(`${target} is not a controller name: a letter or underscore, then letters, digits and underscores, at most 32`)
      }
      const why = setRunsOnAdding(ctx.store, target, runsOn, `${AGENT_LABEL}: run ${target ?? setup.mainName} ${runsOn === 'app' ? 'in the simulator' : 'on a PLC'}`)
      if (why === 'locked') throw new AgentToolError('the project cannot be edited now (a part is open for editing in the Catalog, or the document is read-only)')
      if (why === 'full') throw new AgentToolError(`${target} cannot be added: the project holds at most 31 other controllers`)
      if (why !== null) throw new AgentToolError(`${target} cannot be added (${why})`)
      return { controllers: controllerList(ctx) }
    }
    if (action === 'run_instance') {
      const s = ctx.store.getState()
      let table = s.controller ?? defaultController(s.stProgram, s.stScanMs)
      const instance = str(args, 'instance')
      const index = table.programs.findIndex((p) => p.name.toUpperCase() === instance.toUpperCase())
      if (index < 0) throw new AgentToolError(`no program instance '${instance}' (they are: ${table.programs.map((p) => p.name).join(', ') || 'none'})`)
      const own = table.programs[index]!
      if (own.machinePlc) throw new AgentToolError('Use edit_machine with action="assign_plc" to move a machine between virtual PLCs.')
      if (own.type === undefined) throw new AgentToolError(`${own.name} runs the code outside every PROGRAM, which only the default controller runs`)
      const typed = optStr(args, 'controller')?.trim() || null
      const known = [s.externalPlc.mainName, ...s.externalPlc.controllers.map((c) => c.name)]
      const spelled = typed === null ? null : spelledAs(typed, known)
      const plc = spelled === null || spelled.toLowerCase() === s.externalPlc.mainName.toLowerCase() ? null : spelled
      if (plc !== null && !isControllerName(plc)) throw new AgentToolError(`${plc} is not a controller name`)
      const onPlc = (t: { plc?: string }): boolean =>
        plc === null ? t.plc === undefined || t.plc.toLowerCase() === s.externalPlc.mainName.toLowerCase() : t.plc?.toLowerCase() === plc.toLowerCase()
      if (own.task === undefined && optStr(args, 'task') === undefined) table = setProgramTask(table, index, null, plc ?? undefined)
      else {
        const asked = optStr(args, 'task')
        let task = asked !== undefined ? table.tasks.find((t) => t.name.toUpperCase() === asked.toUpperCase()) : table.tasks.find(onPlc)
        if (asked !== undefined && (!task || !onPlc(task))) throw new AgentToolError(`no task '${asked}' on ${plc ?? s.externalPlc.mainName} (its tasks are: ${table.tasks.filter(onPlc).map((t) => t.name).join(', ') || 'none'})`)
        if (!task) {
          const now = table.tasks.find((t) => own.task !== undefined && t.name.toUpperCase() === own.task.toUpperCase())
          table = addTask(table, plc ?? undefined)
          const at = table.tasks.length - 1
          if (now) table = { ...table, tasks: table.tasks.map((t, i) => (i === at ? { ...t, intervalMs: now.intervalMs, priority: now.priority } : t)) }
          task = table.tasks[at]!
        }
        table = setProgramTask(table, index, task.name)
      }
      const label = `${AGENT_LABEL}: run ${own.name} on ${plc ?? s.externalPlc.mainName}`
      if (plc !== null && !s.externalPlc.controllers.some((c) => c.name.toLowerCase() === plc.toLowerCase())) {
        const plcs = plcsWithAdded(ctx.store, plc)
        if (!plcs) throw new AgentToolError(`${plc} cannot be added: the project holds at most 31 other controllers`)
        ctx.store.commitProgram(label, { controller: table }, { scene: { ...ctx.store.getState().scene, plcs } })
        keepAddedAddress(ctx.store, plc)
      } else commitControllerEdit(ctx.store, table, [], label)
      return { controllers: controllerList(ctx) }
    }
    if (action === 'assign_io') {
      assertTextRuns(ctx.store)
      const list = optStr(args, 'list')
      const s = ctx.store.getState()
      if (!isKnownDialect(s.stDialect)) throw new AgentToolError('this program is in a dialect this version does not run, so I/O cannot be assigned to it')
      const target = ioTargetFor(s.externalPlc)
      const edit = list === undefined ? assignIo(s.scene, s.stProgram, target) : importIoList(s.scene, s.stProgram, list, target)
      if (edit.source !== s.stProgram || edit.scene) {
        ctx.store.commitProgram(`${AGENT_LABEL}: ${list === undefined ? 'assign I/O' : 'import I/O list'}`, { source: edit.source }, edit.scene ? { scene: edit.scene } : undefined)
      }
      return { summary: reportSummary(edit.report), assigned: edit.report.assigned, skipped: edit.report.skipped }
    }
    throw new AgentToolError(`unknown controller action '${action}'`)
  },
}
