import { expect, it } from 'vitest'
import type { Controller, PlcDevice } from '../core/controller'
import { PROJECT_PLC } from '../core/machinePlc'
import { PACKAGE_FORMAT, type PartPackage } from '../core/parts/partPackage'
import { sceneToProject } from '../core/project/project'
import { createPart, createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { defaultController } from '../plc/controller'
import initContacts from './contactModule'
import { contactFactory } from './engine'
import { PlcGroup, samePrograms } from './plcGroup'
import { projectControllers, startProject } from './projectRuntime'
import { runProjectTestWithEngine } from './projectTestRunner'
import { reproduce } from './reproduce'
import { retestInputs } from './retest'
import { hasMachinePlc } from './runInputs'

const factory = contactFactory(await initContacts())
const scene: SceneJSON = { version: SCENE_VERSION, parts: ['a', 'b'].map((id, i) => createPart('group', id, [i, 0, 0])) }
const task = { name: 'Cycle', intervalMs: 10, priority: 3 }
function device(name: string, intervalMs: number, increment: number, binding?: string): PlcDevice {
  return {
    name, scanMs: intervalMs,
    tasks: [{ ...task, intervalMs }],
    programs: [
      { name: 'Main', type: 'Station', task: 'Cycle', binding },
      { name: 'Aux', type: 'Monitor', task: 'Cycle' },
    ],
    links: [{ from: 'Main.Count', to: 'Aux.Seen' }],
    source: `VAR_GLOBAL Total : DINT; END_VAR
PROGRAM Station
VAR_EXTERNAL Total : DINT; END_VAR
VAR_INPUT Go : BOOL; END_VAR
VAR_OUTPUT Count : DINT; Ready : BOOL; END_VAR
Total := Total + ${increment};
Count := Total;
Ready := Go;
END_PROGRAM
PROGRAM Monitor
VAR_INPUT Seen : DINT; END_VAR
END_PROGRAM`,
  }
}

function line(): Controller {
  return {
    tasks: [task],
    programs: [
      { name: 'Feeder', type: 'Station', task: 'Cycle', machineRoot: 'a', machinePlc: 'West' },
      { name: 'Loader', type: 'Station', task: 'Cycle', machineRoot: 'b', machinePlc: 'East' },
    ],
    devices: [device('West', 10, 1, 'Feeder'), device('East', 20, 3, 'Loader')],
    links: [{ from: 'Feeder.Ready', to: 'Loader.Go' }],
  }
}

it('runs different definitions of the same local program, global and task without sharing memory', () => {
  const { programs } = projectControllers(scene, '', line(), 50)
  expect(programs.map(p => p.periodSec)).toEqual([0.05, 0.01, 0.02])
  expect(programs[0]!.source).not.toContain('Station')
  const group = new PlcGroup(programs)
  const port = {
    stepCount: 1, behaviorTagWrites: () => ({ 'Feeder.Go': true }),
    setBehaviorInputTags: () => {},
  }
  group.interleave(port, 0.02)
  group.interleave(port, 0.02)
  const shot = group.snapshot()
  expect(shot.watch).toMatchObject({
    'Feeder.Count': 4, 'Loader.Count': 6, 'West::Total': 4, 'East::Total': 6,
    'West::Aux.Seen': 3, 'East::Aux.Seen': 3, 'Loader.Ready': true,
  })
  expect(shot.watch['Main.Count']).toBeUndefined()
  expect(shot.watch.Total).toBeUndefined()
  expect(shot.scanTimes.map(t => t.task)).toEqual(['West::Cycle', 'East::Cycle'])
  expect(shot.machinePlcs).toEqual([
    expect.objectContaining({ name: 'West', scans: 4 }), expect.objectContaining({ name: 'East', scans: 2 }),
  ])
  group.setForces({ 'West::Total': 99, 'Loader.Count': 77 })
  group.write({ 'East::Total': 100 })
  group.interleave(port, 0.02)
  expect(group.snapshot().watch).toMatchObject({ 'Feeder.Count': 99, 'East::Total': 103, 'Loader.Count': 77 })
  group.setForces({})
  group.controlMachinePlc('West', 'restart')
  group.interleave(port, 0.02)
  expect(group.snapshot().watch).toMatchObject({ 'Feeder.Count': 2, 'East::Total': 106, 'Loader.Count': 106 })
  expect(group.restart(programs)).toBe(true)
  group.interleave(port, 0.02)
  expect(group.snapshot().watch).toMatchObject({ 'Feeder.Count': 2, 'Loader.Count': 3 })
  expect(samePrograms(programs, programs.map(r => r.device ? { ...r, device: { ...r.device, bindings: [] } } : r))).toBe(false)
})

it('keeps the empty project template out of Watch until the supervisor has code', () => {
  const controller = { ...defaultController('', 10), devices: [device('Cell', 10, 1)] }
  const empty = projectControllers(scene, '', controller, 10).programs
  expect(hasMachinePlc(empty, PROJECT_PLC)).toBe(false)
  const shot = new PlcGroup(empty).snapshot()
  expect(shot.machinePlcs?.map(p => p.name)).toEqual(['Cell'])
  expect(shot.scanTimes.map(t => t.task)).toEqual(['Cell::Cycle'])
  const active = projectControllers(scene, 'VAR Tick : BOOL; END_VAR Tick := NOT Tick;', controller, 10).programs
  expect(hasMachinePlc(active, PROJECT_PLC)).toBe(true)
  expect(new PlcGroup(active).snapshot().machinePlcs?.map(p => p.name)).toEqual([PROJECT_PLC, 'Cell'])
})

it('runs a standalone PLC with no project program or machine and addresses its own I/O', () => {
  const controller = { tasks: [], programs: [], devices: [device('Cell', 10, 1)] }
  const project = sceneToProject(scene, '', 'Cell', 10, controller, undefined, 60)
  let compared = 0
  const result = runProjectTestWithEngine(factory, project, {
    duration: 0.6,
    inputs: [{ tag: 'Cell::Main.Go', at: 0.05, value: true }],
    actions: [
      { type: 'setForces', at: 0.1, forces: { 'Cell::Total': 123 } },
      { type: 'setForces', at: 0.3, forces: {} },
      { type: 'controlMachinePlc', name: 'Cell', action: 'restart', at: 0.4 },
    ],
    checks: [
      { tag: 'Cell::Main.Ready', at: 0.2, equals: true },
      { tag: 'Cell::Aux.Seen', at: 0.2, equals: 123 },
      { tag: 'Cell::Total', at: 0.35, min: 124 },
      { tag: 'Cell::Main.Count', at: 0.5, min: 8, max: 12 },
    ],
  }, {
    lockstep: {
      stProgram: '', controller,
      compare(_time, main, other) {
        compared++
        expect(main['Cell::Main.Count']).toBeTypeOf('number')
        expect(other['Cell::Main.Count']).toEqual(main['Cell::Main.Count'])
      },
    },
  })
  expect(compared).toBeGreaterThan(0)
  expect(result.checks.filter(c => !c.ok).map(c => c.detail)).toEqual([])
})

it('leaves sole project aliases on the project and isolates identically named device I/O through a cached rerun', () => {
  const standalone = device('Cell', 10, 3)
  const controller = {
    tasks: [task],
    programs: [{ name: 'Main', type: 'Station', task: 'Cycle' }],
    devices: [standalone],
  }
  const source = device('Other', 10, 1).source
  const kept = new Map()
  for (let i = 0; i < 2; i++) {
    const { programs, links, driven } = projectControllers(scene, source, controller, 10, { kept })
    expect(driven).toEqual(expect.arrayContaining(['Count', 'Main.Count', 'Cell::Main.Count']))
    for (const group of [new PlcGroup(programs), new PlcGroup(programs, { links })]) {
      group.interleave({
        stepCount: 1, behaviorTagWrites: () => ({ Go: true, 'Cell::Main.Go': false }), setBehaviorInputTags() {},
      }, 0.01)
      expect(group.snapshot().outputs).toMatchObject({
        Ready: true, 'Main.Ready': true, 'Cell::Main.Ready': false, Count: 1, 'Cell::Main.Count': 3,
      })
    }
  }
})

it('wires real part signals to a private instance and an ordinary device global', () => {
  const io: PartPackage = {
    format: PACKAGE_FORMAT, id: 'test.deviceIO', name: 'PLC test station',
    params: {
      go: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Cell::Main.Go' },
      ready: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Cell::Main.Ready' },
      total: { type: 'tag', dir: 'in', stType: 'DINT', default: 'Cell::Total' },
      sample: { type: 'tag', dir: 'out', stType: 'DINT', default: 'Sample' },
    },
    behavior: `definePart({ step(ctx) {
      ctx.writeTag(ctx.params.go, true)
      ctx.writeNumber(ctx.params.sample, ctx.readTag(ctx.params.ready) ? ctx.readNumber(ctx.params.total) : -1)
    } })`,
    geometry: {
      kind: 'rig', links: [{ name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0.05, 0] }],
      joints: [], bounds: { length: 1, width: 1, top: 0.1, bottom: 0 },
    },
  }
  const controller = { tasks: [], programs: [], devices: [device('Cell', 10, 1)] }
  const part = createSdkPart(io, 'reader', [0, 0, 0])
  const project = sceneToProject({ version: SCENE_VERSION, parts: [part], packages: [io] }, '', 'Cell', 10, controller)
  const result = runProjectTestWithEngine(factory, project, {
    duration: 0.6, checks: [{ tag: 'Sample', at: 0.5, min: 42, max: 50 }],
  })
  expect(result.checks.filter(c => !c.ok).map(c => c.detail)).toEqual([])
})

it('replays a line and retests a changed device against the same surface', () => {
  const controller = line()
  const engine = startProject(factory, sceneToProject(scene, '', 'Cells', 10, controller, undefined, 60), true)
  try {
    engine.input({ type: 'writePlcVars', values: { 'East::Total': 50 } })
    engine.input({ type: 'setForces', forces: { 'Feeder.Go': true } })
    for (let i = 0; i < 60; i++) engine.step()
    const log = engine.readRun()!
    expect(reproduce(factory, log)).toMatchObject({ mismatch: null, checked: 1 })
    expect(retestInputs(log, { source: '', controller, scanMs: 10 })).toMatchObject({ skippedCount: 0, programChanged: false })
    controller.devices![1] = device('East', 30, 4, 'Loader')
    expect(retestInputs(log, { source: '', controller, scanMs: 10 })).toMatchObject({ skippedCount: 0, programChanged: true })
  } finally {
    engine.dispose()
  }
})
