import { expect, it } from 'vitest'
import { validateController } from '../../core/controller'
import { PROJECT_VERSION } from '../../core/project/project'
import { createPart } from '../../core/scene/scene'
import { SCENE_VERSION } from '../../core/types'
import { renameProgram, renameTask, setTaskTiming } from '../../plc/controllerEdits'
import { EditorStore } from '../store/store'
import { commitControllerEdit } from './controllerCommit'
import { attachMachine, connectPorts, projectPorts } from './machines'
import { changePlcName, createPlc, plcDocument, selectPlc } from './plcDocuments'
import { importStFile } from './stFileTransfer'
import { programTagNamesNow } from './tagVerdicts'

function line() {
  const store = new EditorStore()
  store.loadProject({
    version: PROJECT_VERSION, name: 'Factory',
    scene: { version: SCENE_VERSION, parts: [createPart('group', 'cell', [0, 0, 0])] },
  })
  createPlc(store, 'East')
  createPlc(store, 'West')
  return store
}

it('imports into the selected PLC and clears a stale selection when its creation is undone', async () => {
  const store = line()
  const east = plcDocument(store, 'East')
  const west = plcDocument(store, 'West')
  const before = east.getState().stProgram
  const source = before.replace(':= Enable', ':= NOT Enable')
  await importStFile(store, { name: 'West.st', text: async () => source } as File)
  expect(west.getState().stProgram).toContain(':= NOT Enable')
  expect(east.getState().stProgram).toBe(before)
  expect(store.getState().stProgram).toBe('')
  store.undo()
  expect(west.getState().stProgram).toBe(before)
  expect(store.getState().editingPlc).toBe('West')
  store.undo()
  expect(store.getState().editingPlc).toBeNull()
  expect(store.getState().controller?.devices?.map(d => d.name)).toEqual(['East'])
})

it('edits each PLC with its own task table and text, including undo and a project-only edit', () => {
  const store = line()
  const east = plcDocument(store, 'East')
  const west = plcDocument(store, 'West')
  const project = plcDocument(store, null)
  const before = west.getState().stProgram
  const edited = before.replace(':= Enable', ':= NOT Enable')
  east.setText(edited)
  expect(west.getState().stProgram).toBe(before)
  expect(project.getState().stProgram).toBe('')
  expect(store.undoProgramEditAt(before, false, 'West')).toBe(false)
  expect(store.undoProgramEditAt(edited, false, 'East')).toBe(true)
  expect(east.getState().stProgram).toBe(before)
  expect(store.redoProgramEditAt(before, false, 'East')).toBe(true)
  const faster = setTaskTiming(east.getState().controller!, 0, { intervalMs: 3 })
  commitControllerEdit(east.program, faster, [], 'Faster task')
  expect(west.getState().controller!.tasks[0]!.intervalMs).not.toBe(3)
  expect(east.getState().controller!.tasks[0]!.intervalMs).toBe(3)
  const main = renameTask(project.getState().controller!, 0, 'LineScan')
  commitControllerEdit(project.program, main, [], 'Rename supervisor task')
  expect(project.getState().controller!.tasks[0]!.name).toBe('LineScan')
  expect(east.getState().controller!.tasks[0]!.name).toBe('MainTask')
  expect(west.getState().controller!.tasks[0]!.name).toBe('MainTask')
  const snapshot = store.snapshotProject()
  expect(snapshot.controller?.devices?.map(d => d.source)).toEqual([edited, before])
  expect(validateController(snapshot.controller).ok).toBe(true)
  store.loadProject(snapshot)
  expect(store.getState().editingPlc).toBeNull()
  expect(east.getState().stProgram).toBe(edited)
})

it('wires two unassigned PLCs and follows a renamed PLC without changing either local document', async () => {
  const store = line()
  const s = store.getState()
  const tags = programTagNamesNow({ source: '', controller: s.controller, scanMs: 10, dialect: undefined })
  expect(tags?.map(v => v.name).sort()).toEqual(['East::Main.Enable', 'East::Main.Running', 'West::Main.Enable', 'West::Main.Running'])
  await connectPorts(store, [{ from: 'East::Main.Running', to: 'West::Main.Enable' }])
  expect(() => changePlcName(store, 'West', null)).toThrow()
  expect(() => createPlc(store, 'WEST')).toThrow()
  changePlcName(store, 'East', 'North')
  const table = store.getState().controller!
  expect(table.links).toEqual([{ from: 'North::Main.Running', to: 'West::Main.Enable' }])
  expect(validateController(table).ok).toBe(true)
  expect(validateController({ ...table, devices: [table.devices![1]] }).ok).toBe(false)
  await connectPorts(store, [])
  changePlcName(store, 'North', null)
  expect(store.getState().controller?.devices?.map(d => d.name)).toEqual(['West'])
  store.undo()
  expect(store.getState().controller?.devices).toHaveLength(2)
})

it('keeps public machine ports wired through task and instance edits and isolates private names', async () => {
  const store = line()
  await attachMachine(store, 'cell', { device: 'East', local: 'Main', name: 'Motor' }, new Map())
  const doc = plcDocument(store, 'East')
  const west = plcDocument(store, 'West')
  const project = plcDocument(store, null)
  selectPlc(store, 'East')
  expect(project.getState().controller!.programs.map(p => p.name)).not.toContain('Motor')
  const s = doc.getState()
  const edit = renameProgram(s.stProgram, s.controller!, 0, 'Local')
  commitControllerEdit(doc.program, edit.controller, edit.renames, 'Rename instance')
  expect(doc.tag('Local.Running')).toBe('Motor.Running')
  expect(doc.localValues({ 'Motor.Running': true, 'West::Main.Running': false })).toEqual({ 'Local.Running': true })
  expect(west.localValues({ 'Motor.Running': true, 'West::Main.Running': false })).toEqual({ 'Main.Running': false })
  const surface = await projectPorts(store.getState())
  expect(surface.outputs.sort()).toEqual(['Motor.Running', 'West::Main.Running'])
  expect(() => changePlcName(store, 'East', null)).toThrow()
})
