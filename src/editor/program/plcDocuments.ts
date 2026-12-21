import type { Controller, PlcDevice } from '../../core/controller'
import { defineMessages, t } from '../../core/i18n'
import { isControllerName, splitControllerTag } from '../../core/io/controllerTag'
import { forEachWatchValue } from '../../core/watchTable'
import { defaultController } from '../../plc/controller'
import { renameLinkedTags, type TagRename } from '../../plc/controllerEdits'
import { localTable, projectTable } from '../../plc/deviceInterface'
import { deviceNames, publicDeviceTag } from '../../plc/deviceLink'
import { legacyDevice } from './machineDevices'
import type { TagValue } from '../../plc/types'
import type { EditorState, EditorStore } from '../store/store'
import { rewireTags, tagKeys } from './controllerRewire'
import { unusedMachineName } from './machineName'

const M = defineMessages('plcDocuments', {
  name: 'Use a unique PLC name with up to 32 letters, digits and underscores. Start with a letter or underscore.',
  busy: 'Stop the simulation to edit the PLC.',
  used: 'Detach or reassign the machines on this PLC before removing it.',
  attached: 'Keep each attached machine on a scheduled PROGRAM. To remove it, detach the machine first.',
  named: 'Tasks and programs on this PLC must run locally.',
  duplicate: 'Choose a program name that is unique on the line.',
  missing: 'The selected PLC is no longer in this project.',
  create: 'Create PLC {name}',
  rename: 'Rename PLC {name}',
  remove: 'Remove PLC {name}',
  edit: 'Edit PLC {name}',
  convert: 'Separate PLC {name}',
  wired: 'Remove the equipment wiring to this PLC before removing it.',
  refused: 'Could not edit the PLC',
})

export function selectPlc(store: EditorStore, name: string | null) {
  store.setState({ editingPlc: name, stFileReport: null })
}

function editable(store: EditorStore) {
  const s = store.getState()
  if (s.readOnly || s.running || s.plcModule || s.plcModuleHeld || s.packageEdit || s.externalPlc.enabled || s.stDialect) throw new Error(t(M.busy))
  return s
}

function checkName(s: EditorState, name: string, except?: string) {
  const used = [s.externalPlc.mainName, ...s.externalPlc.controllers.map(c => c.name),
    ...s.controller?.devices?.map(d => d.name) ?? [], ...s.controller?.programs.map(p => p.machinePlc) ?? []]
  if (!isControllerName(name) || used.some(n => n && n !== except && n.toUpperCase() === name.toUpperCase())) throw new Error(t(M.name))
}

export function createPlc(store: EditorStore, name: string) {
  const s = editable(store)
  checkName(s, name)
  const table = s.controller ?? defaultController(s.stProgram, s.stScanMs)
  const device: PlcDevice = {
    name, scanMs: s.stScanMs, source: 'PROGRAM Control\nVAR_INPUT\n    Enable : BOOL;\nEND_VAR\nVAR_OUTPUT\n    Running : BOOL;\nEND_VAR\n\nRunning := Enable;\nEND_PROGRAM\n',
    tasks: [{ name: 'MainTask', intervalMs: s.stScanMs, priority: 10 }],
    programs: [{ name: 'Main', type: 'Control', task: 'MainTask' }],
  }
  store.commitProgram(t(M.create, { name }), { controller: { ...table, devices: [...table.devices ?? [], device] } })
  selectPlc(store, name)
}

/** Explicit conversion keeps a legacy project's original library available to its other PLCs. */
export function separatePlc(store: EditorStore, name: string) {
  const s = editable(store)
  const table = s.controller
  if (!table || table.devices?.some(d => d.name === name)) throw new Error(t(M.missing))
  const instances = table.programs.filter(p => p.machinePlc === name)
  if (!instances.length) throw new Error(t(M.missing))
  checkName(s, name, name)
  const device = legacyDevice(table, s.stProgram, name)
  store.commitProgram(t(M.convert, { name }), { controller: { ...table, devices: [...table.devices ?? [], device] } })
  selectPlc(store, name)
}

export function changePlcName(store: EditorStore, name: string, next: string | null) {
  const s = editable(store)
  const table = s.controller
  if (!table?.devices?.some(d => d.name === name)) throw new Error(t(M.missing))
  if (next === name) return
  if (next !== null) checkName(s, next, name)
  else if (table.programs.some(p => p.machinePlc === name)) throw new Error(t(M.used))
  const renames: TagRename[] = []
  for (const link of table.links ?? []) for (const from of [link.from, link.to]) {
    if (!from.startsWith(name + '::')) continue
    if (!next) throw new Error(t(M.wired))
    renames.push({ from, to: next + from.slice(name.length) })
  }
  for (const part of s.scene.parts) for (const key of tagKeys(part)) {
    const from = (part.params as Record<string, unknown> | undefined)?.[key]
    if (typeof from !== 'string') continue
    const path = splitControllerTag(from)
    if (path.controller?.toUpperCase() !== name.toUpperCase()) continue
    if (!next) throw new Error(t(M.wired))
    renames.push({ from, to: next + '::' + path.local })
  }
  const scene = rewireTags(s.scene, renames)?.scene
  const { devices: all, ...rest } = table
  const devices = all!.flatMap(d => d.name !== name ? [d] : next ? [{ ...d, name: next }] : [])
  const programs = table.programs.map(p => p.machinePlc === name ? { ...p, machinePlc: next } : p)
  store.commitProgram(t(next ? M.rename : M.remove, { name }), {
    controller: renameLinkedTags({ ...rest, programs, ...(devices.length ? { devices } : {}) }, renames),
  }, scene ? { scene } : undefined)
  selectPlc(store, next)
}

/** Keep the public I/O names stable when a local instance or task is renamed. */
export function replacePlc(table: Controller, device: PlcDevice): Controller {
  if (device.tasks.some(task => task.plc) || device.programs.some(p => p.plc || p.machineRoot)) throw new Error(t(M.named))
  const tasks = [...table.tasks]
  const programs = table.programs.map(p => {
    if (p.machinePlc !== device.name) return p
    const own = device.programs.find(q => q.binding === p.name)
    const task = own?.task && device.tasks.find(q => q.name.toLowerCase() === own.task!.toLowerCase())
    if (!own?.type || !task) throw new Error(t(M.attached))
    const i = tasks.findIndex(q => q.name === p.task)
    if (i >= 0) tasks[i] = { ...task, name: p.task! }
    return { ...p, type: own.type }
  })
  return { ...table, tasks, programs, devices: table.devices?.map(d => d.name === device.name ? device : d) }
}

/** The organizer edits the supervisor alone. Keep the machine endpoints needed for line wiring. */
export function replaceProjectTable(table: Controller, next: Controller): Controller {
  if (!table.devices?.length) return next
  const before = projectTable(table)
  const tasks = [...next.tasks]
  const names = new Set(next.programs.map(p => p.name.toUpperCase()))
  const mapped = new Map<string, string>()
  for (const task of table.tasks) {
    if (before.tasks.includes(task)) continue
    const name = unusedMachineName(task.name, tasks.map(t => t.name))
    mapped.set(task.name, name)
    tasks.push({ ...task, name })
  }
  const programs = [...next.programs]
  for (const p of table.programs) {
    if (before.programs.includes(p)) continue
    if (names.has(p.name.toUpperCase())) throw new Error(t(M.duplicate))
    programs.push(p.task && mapped.has(p.task) ? { ...p, task: mapped.get(p.task) } : p)
  }
  return { ...next, tasks, programs, devices: table.devices }
}

export type ProgramStore = Pick<EditorStore, 'getState' | 'commitProgram' | 'revealPanel' | 'showStFileReport'> & {
  commitRename?: (label: string, controller: Controller, source: string, renames: TagRename[]) => void
}

export function plcDocument(store: EditorStore, name: string | null) {
  const selected = (s: EditorState) => s.controller?.devices?.find(d => d.name === name)
  let last: PlcDevice | undefined
  let line: Controller | undefined
  let table: Controller
  const getState = (): EditorState => {
    const s = store.getState()
    if (!s.controller?.devices?.length) return s
    const d = selected(s)
    if (!d) {
      if (line !== s.controller) {
        line = s.controller
        table = projectTable(line)
      }
      return { ...s, controller: table }
    }
    if (last?.programs !== d.programs || last.tasks !== d.tasks || last.links !== d.links) table = localTable(d)
    last = d
    return { ...s, controller: table, stScanMs: d.scanMs, stProgram: d.source,
      externalPlc: { ...s.externalPlc, mainName: d.name, enabled: false, controllers: [] } }
  }
  const reject = (e: unknown) => store.showStFileReport({ headline: t(M.refused), detail: e instanceof Error ? e.message : String(e), items: [], tone: 'error', keepOnEdit: false })
  const commit: EditorStore['commitProgram'] = (label, next, opts) => {
    const state = store.getState()
    const full = state.controller
    if (name === null) {
      try {
        if (full?.devices?.length && next.controller) next = { ...next, controller: replaceProjectTable(full, next.controller) }
        store.commitProgram(label, next, opts)
      } catch (e) { reject(e) }
      return
    }
    const d = selected(state)
    if (!d || !full || state.running || state.readOnly) return
    try {
      const local = next.controller ?? localTable(d)
      const updated: PlcDevice = { name, source: next.source ?? d.source, scanMs: next.scanMs ?? d.scanMs,
        tasks: local.tasks, programs: local.programs, ...(local.links?.length ? { links: local.links } : {}) }
      store.commitProgram(label, { controller: replacePlc(full, updated) }, opts)
    } catch (e) { reject(e) }
  }
  function commitRename(label: string, next: Controller, source: string, renames: TagRename[]) {
    const state = store.getState()
    const d = selected(state)
    if (!d || !state.controller || state.running || state.readOnly) return
    try {
      const updated = { ...d, source, tasks: next.tasks, programs: next.programs, links: next.links }
      const from = deviceNames(d), to = deviceNames(updated)
      const mapped = renames.map(r => ({ from: publicDeviceTag(from, r.from), to: publicDeviceTag(to, r.to) })).filter(r => r.from !== r.to)
      const controller = renameLinkedTags(replacePlc(state.controller, updated), mapped)
      const scene = rewireTags(state.scene, mapped)?.scene
      store.commitProgram(label, { controller }, scene ? { scene } : undefined)
    } catch (e) { reject(e) }
  }
  const program: ProgramStore = {
    getState, commitProgram: commit, revealPanel: panel => store.revealPanel(panel), showStFileReport: report => store.showStFileReport(report),
    ...(name ? { commitRename } : {}),
  }
  return {
    program, getState,
    setText(source: string) {
      if (!name) return store.setStProgram(source)
      const s = store.getState(), d = selected(s)
      if (!d || !s.controller || s.readOnly || s.running || d.source === source) return
      store.commitProgram(t(M.edit, { name }), { controller: { ...s.controller, devices: s.controller.devices!.map(p => p === d ? { ...d, source } : p) } })
    },
    onEdit(cb: (text: string) => void) {
      if (!name) return store.onStProgramEdit(cb)
      let text = selected(store.getState())?.source
      return store.subscribe(() => {
        const next = selected(store.getState())?.source
        if (next !== undefined && next !== text) { text = next; cb(next) }
      })
    },
    tag(key: string) {
      const d = name && selected(store.getState())
      return d ? publicDeviceTag(deviceNames(d), key) : key
    },
    localValues<T extends TagValue>(values: Readonly<Record<string, T>>) {
      const d = name && selected(store.getState())
      if (!d) return values
      const own: Record<string, T> = Object.create(null)
      const bound = new Map(d.programs.map(p => [p.binding, p.name]))
      forEachWatchValue(values, (key, v) => {
        if (key.startsWith(d.name + '::')) own[key.slice(d.name.length + 2)] = v
        else {
          const at = key.indexOf('.')
          const local = at > 0 && bound.get(key.slice(0, at))
          if (local) own[local + key.slice(at)] = v
        }
      })
      return own
    },
  }
}
