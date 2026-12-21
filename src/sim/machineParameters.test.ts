import { describe, expect, it } from 'vitest'
import type { Controller } from '../core/controller'
import { PROJECT_PLC, type MachinePlcAction } from '../core/machinePlc'
import { PACKAGE_FORMAT, type PartPackage } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { sceneToProject } from '../core/project/project'
import { createPart, createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { renameLinkedTags } from '../plc/controllerEdits'
import { machineParameterInputs, plcParameterAccepts, plcParameterSpec } from '../plc/machineParameters'
import initContacts from './contactModule'
import { contactFactory } from './engine'
import { PlcGroup } from './plcGroup'
import { projectControllers, startProject } from './projectRuntime'
import { runProjectTestWithEngine } from './projectTestRunner'
import { reproduce } from './reproduce'
import { retestInputs } from './retest'
import { runStimuli } from './runStimuli'
import { stateAt } from './stateAt'
import { networkArrays } from './fixtures/networkArrays'

const source = `PROGRAM Station
VAR_INPUT Quantity : INT; Delay : TIME; Enabled : BOOL; LabelText : STRING; END_VAR
VAR_OUTPUT Applied : INT; Elapsed : TIME; NameOut : STRING; END_VAR
IF Enabled THEN Applied := Quantity; ELSE Applied := 0; END_IF;
Elapsed := Delay;
NameOut := LabelText;
END_PROGRAM`
const scene: SceneJSON = { version: SCENE_VERSION, parts: ['a', 'b'].map((id, i) => createPart('group', id, [i, 0, 0])) }
const task = { name: 'Cycle', intervalMs: 10, priority: 1 }
const port = { stepCount: 1, behaviorTagWrites: () => ({}), setBehaviorInputTags() {} }

function line(devices: boolean): Controller {
  const names = ['West', 'East']
  return {
    tasks: [task],
    programs: names.map((name, i) => ({
      name, type: 'Station', task: task.name, machineRoot: scene.parts[i]!.id, machinePlc: devices ? name : null,
      parameters: [
        { name: 'Batch', kind: 'number', default: 1, value: i + 3, targets: [{ kind: 'plc', variable: 'Quantity' }] },
        { name: 'Delay', kind: 'number', default: 1000, value: i + 1500, unit: 'ms', targets: [{ kind: 'plc', variable: 'Delay' }] },
        { name: 'Active', kind: 'boolean', default: false, value: true, targets: [{ kind: 'plc', variable: 'Enabled' }] },
        { name: 'Name', kind: 'text', default: '', value: name, targets: [{ kind: 'plc', variable: 'LabelText' }] },
      ],
    })),
    ...(devices ? { devices: names.map(name => ({
      name, scanMs: 10, source, tasks: [task],
      programs: [{ name: 'Main', type: 'Station', task: task.name, binding: name }],
    })) } : {}),
  }
}

it('binds only the selected array cells on a network between machines with no part tags', async () => {
  const project = networkArrays()
  const factory = contactFactory(await initContacts())
  const engine = startProject(factory, project, true)
  try {
    engine.step()
    for (const [west, east] of [[3, 7], [10, 10], [13, 17]]) {
      engine.step()
      const { inputs, outputs } = engine.controller!.snapshot()
      expect(Object.keys(inputs).sort()).toEqual(['East.Rx[-1]', 'West.Rx[-1]'])
      expect(outputs).toEqual({ 'West.Tx[65536]': west, 'East.Tx[65536]': east, 'West.Result': west, 'East.Result': east })
    }
    for (let i = 4; i < 100; i++) engine.step()
    expect(reproduce(factory, engine.readRun()!)).toMatchObject({ mismatch: null, checked: 1 })
  } finally {
    engine.dispose()
  }
})

it.each(['Rx[65537]', 'Rx[-2]', 'Rx[01]', 'Tx[65536]'])('rejects %s as a machine input setting', async variable => {
  const project = networkArrays()
  const target = project.controller!.programs[0]!.parameters![0]!.targets[0]!
  if (target.kind !== 'plc') throw Error('Expected a PLC setting')
  target.variable = variable
  const factory = contactFactory(await initContacts())
  expect(() => startProject(factory, project)).toThrow(/requires a declared elementary VAR_INPUT/)
})

it.each([false, true])('applies each placement on every scan, including after restart, separate PLCs %s', devices => {
  const controller = line(devices)
  const kept = new Map()
  for (const batch of [3, 9]) {
    controller.programs[0]!.parameters![0]!.value = batch
    const { programs, links } = projectControllers(scene, devices ? '' : source, controller, 10, { kept })
    for (const group of [new PlcGroup(programs), new PlcGroup(programs, { links })]) {
      const scan = () => {
        group.interleave(port, 0.01)
        return group.snapshot()
      }
      expect(scan().outputs).toMatchObject({
        'West.Applied': batch, 'West.Elapsed': 1500, 'West.NameOut': 'West',
        'East.Applied': 4, 'East.Elapsed': 1501, 'East.NameOut': 'East',
      })
      group.write({ 'West.Quantity': 10 })
      expect(scan().outputs['West.Applied']).toBe(batch)
      group.setForces({ 'West.Quantity': 5 })
      expect(scan().outputs['West.Applied']).toBe(5)
      group.setForces({})
      expect(scan().outputs['West.Applied']).toBe(batch)
      if (devices) {
        group.controlMachinePlc('West', 'disconnect')
        group.controlMachinePlc('West', 'restart')
        expect(scan().outputs['West.Applied']).toBe(batch)
      }
      expect(group.restart(programs)).toBe(true)
      expect(scan().outputs['West.Applied']).toBe(batch)
    }
  }
})

it('refuses unavailable inputs, type changes and competing link writers before the first scan', () => {
  const table = line(true)
  const run = () => projectControllers(scene, '', table, 10)
  const p = table.programs[0]!.parameters![0]!
  p.targets = [{ kind: 'plc', variable: 'Applied' }]
  expect(run).toThrow(/West.Applied.*VAR_INPUT/)
  p.targets = [{ kind: 'plc', variable: 'Quantity' }]
  p.default = 1.25
  expect(run).toThrow(/West.Quantity.*INT/)
  p.default = 1
  table.links = [{ from: 'East.Applied', to: 'West.Quantity' }]
  expect(run).toThrow(/PLC link.*West.Quantity/)
  delete table.links
  table.devices![0]!.links = [{ from: 'Main.Applied', to: 'Main.Quantity' }]
  expect(run).toThrow(/PLC link.*West.Quantity/)
})

it('detects a part driving a configured input by default under its bare alias', () => {
  const table = line(false)
  table.programs.pop()
  const io: PartPackage = {
    format: PACKAGE_FORMAT, id: 'test.parameter', name: 'Counter',
    params: { tag: { type: 'tag', dir: 'out', stType: 'INT', default: 'Quantity' } },
    behavior: 'definePart({ step() {} })',
    geometry: {
      kind: 'rig', links: [{ name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0.05, 0] }],
      joints: [], bounds: { length: 1, width: 1, top: 0.1, bottom: 0 },
    },
  }
  registerPackage(io)
  try {
    const parts = [...scene.parts, createSdkPart(io, 'counter', [0, 0, 0])]
    expect(() => projectControllers({ ...scene, parts }, source, table, 10)).toThrow(/part already writes "West.Quantity"/)
  } finally { clearPackages() }
})

it('renames a PLC input without touching the same variable on a different PLC', () => {
  const next = renameLinkedTags(line(true), [{ from: 'West.Quantity', to: 'West.Size' }])
  expect(machineParameterInputs(next)).toMatchObject({ 'West.Size': 3, 'East.Quantity': 4 })
  expect(machineParameterInputs(next)['West.Quantity']).toBeUndefined()
})

it('checks supported PLC types and widths before a parameter can wrap or change type', () => {
  expect(plcParameterSpec('TIME')?.unit).toBe('ms')
  expect(plcParameterAccepts('SINT', 128)).toBe(false)
  expect(plcParameterAccepts('UINT', -1)).toBe(false)
  expect(plcParameterAccepts('DINT', 1.2)).toBe(false)
  expect(plcParameterAccepts('REAL', 1.2)).toBe(true)
  expect(plcParameterAccepts('REAL', 1e100)).toBe(false)
  expect(plcParameterAccepts('LREAL', Infinity)).toBe(false)
  expect(plcParameterAccepts('BOOL', 1)).toBe(false)
  expect(plcParameterAccepts('STRING', false)).toBe(false)
  expect(plcParameterAccepts('ENUM', 'Busy')).toBe(false)
})

it('records the configured PLC inputs in the startup wiring for replay', async () => {
  const factory = contactFactory(await initContacts())
  const project = sceneToProject(scene, '', 'Cells', 10, line(true), undefined, 60)
  const engine = startProject(factory, project, true)
  try {
    for (let i = 0; i < 60; i++) engine.step()
    expect(reproduce(factory, engine.readRun()!)).toMatchObject({ mismatch: null, checked: 1 })
  } finally { engine.dispose() }
})

describe('machine PLC actions', () => {
  const actionSource = `PROGRAM Station
VAR_INPUT PeerReady : BOOL; END_VAR
VAR_OUTPUT Ready : BOOL; Count : DINT; END_VAR
Count := Count + 1;
Ready := TRUE;
END_PROGRAM`
  const actionLine = sceneToProject({ version: SCENE_VERSION, parts: [createPart('group', 'cell', [0, 0, 0])] },
    actionSource, 'Line', 10, {
      tasks: [{ name: 'Cycle', intervalMs: 10, priority: 1 }],
      programs: [
        { name: 'Line', type: 'Station', task: 'Cycle' },
        { name: 'Receiver', type: 'Station', task: 'Cycle', machineRoot: 'cell', machinePlc: 'ReceiverPLC' },
      ],
      links: [{ from: 'Receiver.Ready', to: 'Line.PeerReady' }],
    }, undefined, 60)

  it('replays PLC operations at scan boundaries and runs those same actions as a project test', async () => {
    const factory = contactFactory(await initContacts())
    const engine = startProject(factory, actionLine, true)
    try {
      const until = (step: number) => { while (engine.world.stepCount < step) engine.step() }
      const command = (action: MachinePlcAction, name = 'ReceiverPLC') =>
        engine.input({ type: 'controlMachinePlc', name, action })
      until(12)
      command('stop')
      until(24)
      command('start')
      until(30)
      command('disconnect')
      until(42)
      command('connect')
      until(48)
      command('restart')
      until(54)
      command('stop', PROJECT_PLC)
      until(60)
      const state = engine.controller!.snapshot()
      expect(state.machinePlcs).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: PROJECT_PLC, state: 'stopped' }),
        expect.objectContaining({ name: 'ReceiverPLC', state: 'running', connected: true }),
      ]))
      expect(state.watch?.['Receiver.Count']).toBeGreaterThan(10)
      expect(state.watch?.['Receiver.Count']).toBeLessThan(21)

      const log = engine.readRun()!
      expect(reproduce(factory, log)).toMatchObject({ mismatch: null, checked: 1 })
      expect(retestInputs(log, { source: actionSource, controller: actionLine.controller, scanMs: 10 }))
        .toMatchObject({ programChanged: false, skippedCount: 0 })
      const history = stateAt(factory, log, { times: [0.3, 0.6], include: { plc: true, interventions: true } })
      expect(history.states[0]).toMatchObject({
        plc: { machinePlcs: expect.arrayContaining([expect.objectContaining({ name: 'ReceiverPLC', state: 'stopped' })]) },
        interventions: { rows: expect.arrayContaining([expect.objectContaining({ type: 'controlMachinePlc', target: 'ReceiverPLC stop' })]) },
      })
      expect(history.states[1]).toMatchObject({
        plc: { machinePlcs: expect.arrayContaining([expect.objectContaining({ name: 'ReceiverPLC', state: 'running', connected: false })]) },
      })
      const { actions, unsupportedCount } = runStimuli(log)
      expect(unsupportedCount).toBe(0)
      expect(actions.map(a => a.at)).toEqual([0.2, 0.4, 0.5, 0.7, 0.8, 0.9])
      const result = runProjectTestWithEngine(factory, actionLine, {
        duration: 1, actions,
        checks: [
          { tag: 'Line.PeerReady', at: 0.1, equals: true },
          { tag: 'Line.PeerReady', at: 0.3, equals: false },
          { tag: 'Line.PeerReady', at: 0.47, equals: true },
          { tag: 'Line.PeerReady', at: 0.6, equals: false },
          { tag: 'Receiver.Count', at: 0.65, min: 40, max: 50 },
          { tag: 'Line.PeerReady', at: 0.77, equals: true },
          { tag: 'Receiver.Count', at: 0.96, min: 10, max: 20 },
        ],
      })
      expect(result.checks.filter(c => !c.ok).map(c => c.detail)).toEqual([])
    } finally {
      engine.dispose()
    }
  })

  it('refuses a stale machine PLC target before stepping', async () => {
    const factory = contactFactory(await initContacts())
    expect(() => runProjectTestWithEngine(factory, actionLine, {
      duration: 1, actions: [{ at: 0.1, type: 'controlMachinePlc', name: 'OldName', action: 'restart' }],
      checks: [{ tag: 'Line.PeerReady', at: 0.5, equals: true }],
    })).toThrow(/No virtual machine PLC named "OldName"/)
  })
})
