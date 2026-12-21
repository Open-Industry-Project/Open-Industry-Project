import { describe, expect, it } from 'vitest'
import { createPart } from '../../core/scene/scene'
import { SCENE_VERSION } from '../../core/types'
import { renameProgram } from '../../plc/controllerEdits'
import { commitControllerEdit } from '../program/controllerCommit'
import { connectPorts, detachMachine } from '../program/machines'
import { saveMachineParameter } from '../program/machineParameters'
import { EditorStore } from '../store/store'
import { callAgentTool, type AgentController } from './tools'

const send = 'PROGRAM Supply VAR_OUTPUT Start, Extra : BOOL; Count : INT; END_VAR Start := TRUE; END_PROGRAM'
const receive = 'PROGRAM Accept VAR_INPUT Go : BOOL; END_VAR VAR_OUTPUT Moving : BOOL; END_VAR Moving := Go; END_PROGRAM'
const a = { root: 'a', port: 'Send' }
const b = { root: 'b', port: 'Receive' }
const join = { a, b, physical: false, logical: true }

async function setup() {
  const store = new EditorStore()
  store.loadScene({ version: SCENE_VERSION, parts: [createPart('group', 'a', [0, 0, 0]), createPart('group', 'b', [5, 0, 0])] })
  store.commitProgram('Empty', { source: '', controller: null })
  const controller = { plcWatch: { 'A.Start': true } } as unknown as AgentController
  async function call(name: string, args: unknown = {}) {
    const r = await callAgentTool({ store, controller }, name, args)
    if (!r.ok) throw new Error(r.error)
    return r.value
  }
  await call('edit_machine', { action: 'attach', root: 'a', source: send, name: 'A', mapping: {} })
  await call('edit_machine', { action: 'attach', root: 'b', source: receive, name: 'B', mapping: {} })
  await call('edit_machine', { action: 'set_port', root: 'a', port: { name: 'Send', signals: [
    { name: 'Request', variable: 'Start' }, { name: 'Control', variable: 'Extra' }, { name: 'Count', variable: 'Count' },
  ] } })
  await call('edit_machine', { action: 'set_port', root: 'b', port: { name: 'Receive', signals: [{ name: 'Request', variable: 'Go' }] } })
  return { store, call }
}

describe('agent machine connections', () => {
  it('applies public settings to a placement in a single undo step', async () => {
    const { store, call } = await setup()
    await call('edit_machine', { action: 'set_port', root: 'b', remove: 'Receive' })
    await saveMachineParameter(store, 'b', { name: 'Auto start', kind: 'boolean', default: true, value: true,
      targets: [{ kind: 'plc', variable: 'Go' }] })
    const before = store.getState().controller
    await expect(call('edit_machine', { action: 'configure', root: 'b', values: { 'Auto start': 1 } })).rejects.toThrow()
    await expect(call('edit_machine', { action: 'configure', root: 'b', values: { Unknown: false } })).rejects.toThrow()
    expect(store.getState().controller).toBe(before)
    await call('edit_machine', { action: 'configure', root: 'b', values: { 'Auto start': false } })
    expect(await call('get_machines')).toMatchObject({ machines: [{ root: 'a' }, { root: 'b', parameters: [{ name: 'Auto start', value: false, default: true }] }] })
    store.undo()
    expect(store.getState().controller).toEqual(before)
  })

  it('selects a local PLC document and retimes only its MainTask', async () => {
    const { call } = await setup()
    expect(await call('get_program', { plc: 'B' })).toMatchObject({ source: receive })
    await call('configure_controller', { action: 'set_task', plc: 'A', task: 'MainTask', intervalMs: 37 })
    expect(await call('get_program', { plc: 'A' })).toMatchObject({ tasks: [{ intervalMs: 37 }] })
    expect(await call('get_program', { plc: 'B' })).not.toMatchObject({ tasks: [{ intervalMs: 37 }] })
    await call('set_program', { plc: 'A', source: send.replace('TRUE', 'FALSE') })
    expect(await call('get_program', { plc: 'A' })).toMatchObject({ source: send.replace('TRUE', 'FALSE') })
    expect(await call('get_program')).toMatchObject({ source: '', tasks: [{ name: 'MainTask' }] })
    await expect(call('configure_controller', { action: 'set_task', plc: 'Missing', task: 'MainTask', priority: 5 })).rejects.toThrow(/No PLC/)
  })
  it('assigns a machine to a virtual PLC or the project PLC and validates network delays', async () => {
    const { store, call } = await setup()
    expect(await call('get_machines')).toMatchObject({ machines: [{ machinePlc: 'A' }, { machinePlc: 'B' }] })
    await expect(call('control_sim', { action: 'machine_plc', name: 'A', plcAction: 'stop' })).rejects.toThrow(/during a run/)
    await call('edit_machine', { action: 'assign_plc', root: 'b', name: 'A' })
    expect(await call('get_machines', { previewConnection: { ...join, delayMs: 50 } })).toMatchObject({ compatible: false })
    await call('edit_machine', { action: 'assign_plc', root: 'b', name: '$project' })
    expect(await call('get_machines')).toMatchObject({ machines: [{ machinePlc: 'A' }, { machinePlc: '$project' }] })
    await call('edit_machine', { action: 'connect', ...join, delayMs: 50 })
    expect(store.getState().controller?.connections?.[0]?.delayMs).toBe(50)
    await expect(call('edit_machine', { action: 'assign_plc', root: 'b', name: 'A' })).rejects.toThrow(/delay/i)
  })

  it('inspects typed signals, previews the mapping, refuses type errors and permits a custom override without moving parts', async () => {
    const { store, call } = await setup()
    const before = store.getState()
    expect(await call('get_machines')).toMatchObject({
      issues: [], machines: [
        { root: 'a', ports: [{ declarations: expect.arrayContaining([expect.objectContaining({ tag: 'A.Start', direction: 'output', type: 'BOOL', value: true })]) }] },
        { root: 'b' },
      ],
    })
    expect(await call('get_machines', { previewConnection: join })).toMatchObject({ compatible: true, poses: [], links: [{ from: 'A.Start', to: 'B.Go' }] })
    await expect(call('edit_machine', { action: 'connect', ...join, mappings: [{ from: 'A.Count', to: 'B.Go' }] })).rejects.toThrow(/INT.*BOOL/)
    await expect(call('edit_machine', { action: 'connect', ...join, mappings: [{ from: 'B.Moving', to: 'B.Go' }] })).rejects.toThrow(/opposite port/)
    expect(store.getState()).toBe(before)
    const result = await call('edit_machine', { action: 'connect', ...join, mappings: [{ from: 'A.Extra', to: 'B.Go' }] }) as { id: string }
    expect(store.getState().scene).toBe(before.scene)
    expect(store.getState().controller?.links).toEqual([{ from: 'A.Extra', to: 'B.Go', connection: result.id }])
    await call('edit_machine', { action: 'disconnect', id: result.id })
    await call('undo')
    expect(store.getState().controller?.connections).toHaveLength(1)
    await call('undo')
    expect(store.getState().controller).toEqual(before.controller)
  })

  it('protects grouped wires and diagnoses a missing wire without reconstructing it', async () => {
    const { store, call } = await setup()
    await call('edit_machine', { action: 'connect', ...join })
    await expect(connectPorts(store, [])).rejects.toThrow(/Disconnect/)
    const { links, ...controller } = store.getState().controller!
    expect(links).toHaveLength(1)
    store.commitProgram('Lost PLC links', { controller })
    const report = await call('get_machines') as { issues: string[] }
    expect(report.issues.join(' ')).toMatch(/Choose a source for "B.Go"/)
    expect(store.getState().controller?.links).toBeUndefined()
  })

  it('follows port, tag and instance renames and removes only owned links on detach and delete', async () => {
    const { store, call } = await setup()
    const { id } = await call('edit_machine', { action: 'connect', ...join }) as { id: string }
    await call('edit_machine', { action: 'set_port', root: 'b', previousName: 'Receive', port: { name: 'Control', signals: [{ name: 'Request', variable: 'Go' }] } })
    await call('apply_edits', { edits: [{ op: 'rename_tag', pou: 'Accept', from: 'Go', to: 'StartNow' }] })
    const s = store.getState()
    const edit = renameProgram(s.stProgram, s.controller!, s.controller!.programs.findIndex((p) => p.name === 'B'), 'Drive')
    commitControllerEdit(store, edit.controller, edit.renames, 'Rename station')
    expect(await call('get_machines')).toMatchObject({
      issues: [], connections: [{ a, b: { root: 'b', port: 'Control' } }],
      links: [{ from: 'A.Start', to: 'Drive.StartNow', connection: id }],
    })
    await expect(call('edit_machine', { action: 'set_port', root: 'b', remove: 'Control' })).rejects.toThrow(/Disconnect/)
    detachMachine(store, 'b')
    expect(await call('get_machines')).toMatchObject({ issues: [], machines: [{ root: 'a' }], links: [], connections: [] })
    store.undo()
    await call('apply_edits', { edits: [{ op: 'delete', ids: ['a'] }] })
    expect(await call('get_machines')).toMatchObject({ issues: [], machines: [{ root: 'b' }], links: [], connections: [] })
    await call('undo')
    expect(store.getState().controller?.connections).toHaveLength(1)
  })

  it('can seat a mechanical pair without creating any PLC links', async () => {
    const { store, call } = await setup()
    for (const { root, port } of [a, b]) {
      const physical = { position: [0, 1, 0], rotation: [0, 0, 0], kind: 'socket', direction: 'both' }
      await call('edit_machine', { action: 'set_port', root, previousName: port, port: { name: port, physical } })
    }
    const request = { a, b, physical: true, logical: false }
    expect(await call('get_machines', { previewConnection: request })).toMatchObject({ compatible: true, links: [], poses: [{ id: 'b', position: [0, 0, 0] }] })
    await call('edit_machine', { action: 'connect', ...request })
    expect(store.getState().controller?.links).toBeUndefined()
    expect(store.getState().scene.parts[1]!.position).toEqual([0, 0, 0])
    await expect(call('edit_machine', { action: 'connect', ...request })).rejects.toThrow(/already has a physical connection/)
    await call('undo')
    expect(store.getState().scene.parts[1]!.position).toEqual([5, 0, 0])
  })
})
