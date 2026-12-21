/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { clearPackages } from '../../core/parts/partRegistry'
import { PROJECT_VERSION, type ProjectJSON } from '../../core/project/project'
import { oipBytesToProject, projectToOipBytes } from '../../core/project/projectArchive'
import type { TestSpec } from '../../core/project/projectTest'
import { machinePortPose } from '../../core/scene/machinePorts'
import { SCENE_VERSION } from '../../core/types'
import initContacts from '../../sim/contactModule'
import { bakePart } from '../parts/bakePart'
import { FOLDER_OPTIONS } from '../project/folderOptions'
import { readMachineFile } from '../project/machineFile'
import { runProjectTest } from '../project/projectTestRunner'
import { EditorStore } from '../store/store'
import { connectMachines, disconnectMachines, interfaceIssues, previewMachines, saveMachinePort } from './machineInterfaces'
import { attachedProgram, exportMachine, importMachine, projectPorts } from './machines'
import { configureMachine, machineParameterOptions, removeMachineParameter, saveMachineParameter } from './machineParameters'
import { yawParts } from '../../core/scene/offsetParts'
import { machineLocalPosition } from '../../core/scene/machineSettings'

const contacts = await initContacts()
const example = (name: string) => readFileSync('examples/machines/' + name)

async function open(bytes: Uint8Array) {
  const result = await oipBytesToProject(bytes, { bakePart })
  if (!result.ok) throw new Error(result.errors.join('\n'))
  expect(result.repairs).toBeUndefined()
  return result.project
}

async function separateMachines() {
  const store = new EditorStore()
  store.loadProject({ version: PROJECT_VERSION, name: 'Transfer test', scene: { version: SCENE_VERSION, parts: [] } })
  const feeder = await importMachine(store, example('Feeder.oipmachine'))
  const receiver = await importMachine(store, example('Receiver.oipmachine'))
  const join = {
    a: { root: feeder.machineRoot, port: 'Outfeed' },
    b: { root: receiver.machineRoot, port: 'Infeed' },
    logical: true, physical: true,
  }
  return { store, join }
}

function verify(project: ProjectJSON, spec: TestSpec) {
  const result = runProjectTest(contacts, project, spec)
  expect(result.checks).toHaveLength(spec.checks.length)
  expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
}

afterEach(() => clearPackages())

describe('carton transfer between independent machines', () => {
  it('configures two copies independently and carries their values and defaults through export', async () => {
    const { store, join } = await separateMachines()
    const copy = await importMachine(store, example('Feeder.oipmachine'))
    const before = store.getState()
    const root = join.a.root
    configureMachine(store, root, { 'Belt speed': 1.2, 'Automatic feed': false })
    const state = store.getState()
    expect(state.controller!.devices).toEqual(before.controller!.devices)
    const speed = (id: string) => machineParameterOptions(state, id).find(o => o.target.kind === 'part' && o.target.key === 'speed')!.value
    expect(speed(root)).toBe(1.2)
    expect(speed(copy.machineRoot)).toBe(0.8)
    verify(store.snapshotProject(), { duration: 4, checks: [
      { tag: 'Feeder.Feed', from: 0.2, always: true, equals: false },
      { tag: 'Feeder.Supplied', at: 3.9, equals: 0 },
      { tag: copy.name + '.Supplied', at: 3.9, equals: 1 },
    ] })
    const archive = await exportMachine(state, root)
    const third = await importMachine(store, archive)
    const settings = third.parameters!
    expect(settings.find(p => p.name === 'Belt speed')).toMatchObject({ value: 1.2, default: 0.8 })
    expect(settings.find(p => p.name === 'Automatic feed')).toMatchObject({ value: false, default: true })
    configureMachine(store, third.machineRoot, Object.fromEntries(settings.map(p => [p.name, p.default])))
    expect(attachedProgram(store.getState(), root)!.parameters).toEqual(attachedProgram(state, root)!.parameters)
    expect(attachedProgram(store.getState(), third.machineRoot)!.parameters!.every(p => p.value === p.default)).toBe(true)
  })

  it('resizes a rotated machine, moves its sensor and seats the adjacent machine in one undo step', async () => {
    const { store, join } = await separateMachines()
    const root = join.a.root
    const scene = store.getState().scene
    store.commit('Turn feeder', { ...scene, parts: yawParts(scene.parts, [root], Math.PI / 2) })
    await connectMachines(store, join)
    const before = store.getState()
    const byId = (id: string) => store.getState().scene.parts.find(p => p.id === id)!
    const peer = byId(join.b.root).position
    const eye = before.scene.parts.find(p => p.name === 'Stage eye')!
    const eyeX = () => machineLocalPosition(byId(root), byId(eye.id))[0]
    const prior = eyeX()
    configureMachine(store, root, { 'Belt length': 5 })
    const after = store.getState()
    expect(eyeX()).toBeCloseTo(prior + 2)
    expect(byId(join.b.root).position[0]).toBeCloseTo(peer[0])
    expect(byId(join.b.root).position[2]).toBeCloseTo(peer[2] - 2)
    expect(interfaceIssues(after, await projectPorts(after))).toEqual([])
    expect(after.controller!.links).toEqual(before.controller!.links)
    store.undo()
    expect(store.getState().scene).toEqual(before.scene)
    expect(store.getState().controller).toEqual(before.controller)
    store.redo()
    expect(store.getState().scene).toEqual(after.scene)
    verify(store.snapshotProject(), { duration: 16, checks: [{ tag: 'Receiver.Discharged', at: 15.9, min: 1 }] })
  })

  it('rejects invalid or conflicting targets atomically and can release an input for line wiring', async () => {
    const { store, join } = await separateMachines()
    const root = join.a.root
    const before = store.getState()
    const settings = attachedProgram(before, root)!.parameters!
    const automatic = settings.find(p => p.name === 'Automatic feed')!
    expect(() => configureMachine(store, root, { 'Automatic feed': false, 'Belt length': 0 })).toThrow()
    expect(() => configureMachine(store, root, { unknown: true })).toThrow()
    await expect(saveMachineParameter(store, root, { ...automatic, name: 'Duplicate' })).rejects.toThrow()
    for (const variable of ['ReadyToReceive', 'StageEye', 'RunBelt']) {
      await expect(saveMachineParameter(store, root, { ...automatic, name: variable, targets: [{ kind: 'plc', variable }] })).rejects.toThrow()
    }
    expect(store.getState().controller).toBe(before.controller)
    expect(store.getState().scene).toBe(before.scene)
    removeMachineParameter(store, root, automatic.name)
    expect(attachedProgram(store.getState(), root)!.parameters).toHaveLength(settings.length - 1)
    store.undo()
    expect(store.getState().controller).toEqual(before.controller)
  })

  it('runs each machine by itself without a line controller', async () => {
    const feeder = await open(example('Feeder.oipmachine'))
    verify(feeder, {
      duration: 5,
      checks: [
        { tag: 'Feeder.ProductAvailable', from: 3, always: true, equals: true },
        { tag: 'Feeder.Waiting', from: 3, always: true, equals: true },
        { tag: 'Feeder.Supplied', at: 4.8, equals: 1 },
        { probe: { count: { zone: { min: [1.9, 0.8, -0.4], max: [2.5, 1.2, 0.4] } } }, at: 4.8, equals: 1 },
      ],
    })
    const receiver = await open(example('Receiver.oipmachine'))
    verify(receiver, {
      duration: 1,
      uses: [{ part: 'hold', at: 0.2 }, { part: 'hold', at: 0.6 }],
      checks: [
        { tag: 'Receiver.ReadyToReceive', at: 0.1, equals: true },
        { tag: 'Receiver.ReadyToReceive', at: 0.4, equals: false },
        { tag: 'Receiver.ReadyToReceive', at: 0.9, equals: true },
      ],
    })
  })

  it('previews alignment and wiring, connects in one undo step and preserves both through a project archive', async () => {
    const { store, join } = await separateMachines()
    const before = store.getState()
    const surface = await projectPorts(before)
    const preview = previewMachines(before, surface, join)
    expect(preview.issues).toEqual([])
    expect(preview.links).toHaveLength(4)
    expect(preview.parts).not.toEqual(before.scene.parts)
    expect(store.getState()).toBe(before)
    const connection = await connectMachines(store, join)
    const connected = store.getState()
    expect(connected.scene.parts).toEqual(preview.parts)
    expect(connected.controller!.links).toEqual(preview.links)
    expect(connected.controller!.connections).toEqual([connection])
    store.undo()
    expect(store.getState().scene).toEqual(before.scene)
    expect(store.getState().controller).toEqual(before.controller)
    store.redo()
    const restored = new EditorStore()
    restored.loadProject(await open(await projectToOipBytes(store.snapshotProject(), FOLDER_OPTIONS)))
    const state = restored.getState()
    expect(state.controller).toEqual(connected.controller)
    expect(interfaceIssues(state, await projectPorts(state))).toEqual([])
    const out = attachedProgram(state, join.a.root)!.ports![0]!
    const input = attachedProgram(state, join.b.root)!.ports![0]!
    const a = machinePortPose(state.scene.parts, join.a.root, out)!
    const b = machinePortPose(state.scene.parts, join.b.root, input)!
    expect(Math.hypot(...a.position.map((n, i) => n - b.position[i]!))).toBeLessThan(0.001)
    const exported = await readMachineFile(await exportMachine(state, join.a.root))
    expect(exported.ports).toEqual([out])
    expect(exported.source).not.toContain('PROGRAM ReceiveCarton')
    disconnectMachines(restored, connection.id)
    expect(restored.getState().controller!.links).toBeUndefined()
    expect(restored.getState().scene).toBe(state.scene)
    await connectMachines(restored, join)

    // The actual exit is blocked by a held carton. The PLC must wait for its removal count.
    verify(restored.snapshotProject(), {
      duration: 18,
      faults: [{
        kind: 'jam', at: 0, until: 10, zone: { min: [4.9, 0.8, -0.35], max: [5.1, 1.2, 0.35] },
      }],
      checks: [
        { tag: 'Receiver.ExitEye', from: 7, until: 9.9, always: true, equals: true },
        { tag: 'Feeder.Waiting', from: 7, until: 9.9, always: true, equals: true },
        { tag: 'Feeder.Released', at: 9.9, equals: 1 },
        { tag: 'Receiver.Discharged', at: 9.9, equals: 0 },
        { tag: 'Feeder.Released', at: 17.8, min: 2 },
        { tag: 'Receiver.Discharged', at: 17.8, min: 2 },
      ],
    })
  })

  it('runs the carried HOLD test and keeps a duplicate isolated from the original handshake', async () => {
    const project = await open(example('CartonTransfer.oip'))
    expect(project.tests).toHaveLength(2)
    for (const spec of project.tests!) verify(project, spec)
    const store = new EditorStore()
    store.loadProject(project)
    const root = project.controller!.connections![0]!.a.root
    store.select(root)
    store.duplicateSelection()
    const state = store.getState()
    const copy = attachedProgram(state, state.selectedIds[0]!)!
    expect(copy.name).toBe('Feeder_2')
    expect(copy.machinePlc).toBe('Feeder_2')
    const port = copy.ports![0]!
    expect(state.scene.parts.find((p) => p.id === port.physical!.anchor)!.parent).toBe(copy.machineRoot)
    expect(state.controller!.links).toHaveLength(4)
    expect(interfaceIssues(state, await projectPorts(state))).toEqual([])
    verify(store.snapshotProject(), {
      duration: 12,
      checks: [
        { tag: 'Feeder_2.Waiting', from: 3, always: true, equals: true },
        { tag: 'Feeder_2.Released', at: 11.9, equals: 0 },
        { tag: 'Feeder.Released', at: 11.9, min: 2 },
        { tag: 'Receiver.Discharged', at: 11.9, min: 2 },
      ],
    })
  })

  it('rejects mismatched widths before either moving the receiver or connecting the PLC', async () => {
    const { store, join } = await separateMachines()
    const inlet = attachedProgram(store.getState(), join.b.root)!.ports![0]!
    await saveMachinePort(store, join.b.root, { ...inlet, physical: { ...inlet.physical!, width: 0.4 } }, inlet.name)
    const before = store.getState()
    const proposal = previewMachines(before, await projectPorts(before), join)
    expect(proposal.issues.join(' ')).toMatch(/width/i)
    await expect(connectMachines(store, join)).rejects.toThrow(/width/i)
    expect(store.getState()).toBe(before)
  })
})
