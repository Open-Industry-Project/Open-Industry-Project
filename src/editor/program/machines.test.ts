import { afterEach, describe, expect, it } from 'vitest'
import type { PartPackage } from '../../core/parts/partPackage'
import { clearPackages, getPackage, registerPackage } from '../../core/parts/partRegistry'
import { PROJECT_VERSION, serializeProject, validateProject } from '../../core/project/project'
import { folderFilesToProject, projectToFolderFiles } from '../../core/project/projectFolder'
import { createPart } from '../../core/scene/scene'
import { machineSignals } from '../../core/scene/machineLayout'
import { SCENE_VERSION, type PartInstance, type SdkPart } from '../../core/types'
import { buildPackage } from '../../sim/buildPackage'
import initContacts from '../../sim/contactModule'
import { networkArrays } from '../../sim/fixtures/networkArrays'
import { FOLDER_OPTIONS } from '../project/folderOptions'
import { readMachineFile, writeMachineFile } from '../project/machineFile'
import { runProjectTest } from '../project/projectTestRunner'
import { EditorStore } from '../store/store'
import { connectMachines, inspectMachines, removeMachinePort, saveMachinePort } from './machineInterfaces'
import { configureMachine, machineParameterOptions, saveMachineParameter } from './machineParameters'
import {
  attachMachine, attachedProgram, availableDevicePrograms, availablePrograms, connectPorts, detachMachine,
  deviceProgramSource, exportMachine, importMachine, projectPorts,
  freshMachinePlc, isMachineGroup, machineTable, selectedMachine, setMachinePlc, signalMapping, starterProgram,
} from './machines'
import { machineVariables } from './machineVariables'

const contacts = await initContacts()
const geometry: PartPackage['geometry'] = {
  kind: 'rig', joints: [], bounds: { length: 0.2, width: 0.2, top: 0.2, bottom: 0 },
  links: [{ name: 'body', shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, offset: [0, 0.1, 0] }],
}
const eye = buildPackage({ id: 'test.eye', name: 'Sensor', geometry }, `
definePart({
  params: { tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Present' } },
  step(ctx) { ctx.writeTag(ctx.params.tag, false) },
})`)
const motor = buildPackage({ id: 'test.motor', name: 'Motor', geometry }, `
definePart({
  params: {
    command: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Start' },
    feedback: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Feedback' },
  },
  step(ctx) { ctx.writeTag(ctx.params.feedback, ctx.readTag(ctx.params.command)) },
})`)

const source = `PROGRAM Transfer
VAR_INPUT Detect, Turning, Go : BOOL; END_VAR
VAR_OUTPUT Run, Done : BOOL; END_VAR
VAR Latched : BOOL; END_VAR
IF Detect OR Go THEN Latched := TRUE; END_IF;
Run := Latched;
Done := Turning;
END_PROGRAM`
const line = `PROGRAM Line
VAR_INPUT Turning : BOOL; END_VAR
VAR_OUTPUT Run : BOOL; END_VAR
Run := TRUE;
END_PROGRAM`
const mapping = new Map([['Present', 'Detect'], ['Start', 'Run'], ['Feedback', 'Turning']])
const equipment: PartInstance[] = [
  { ...createPart('group', 'cell', [0.5, 0, 0]), name: 'Transfer' },
  { id: 'eye', type: 'part', packageId: eye.id, position: [0, 0, 0], rotationY: 0, parent: 'cell', params: {} },
  { id: 'drive', type: 'part', packageId: motor.id, position: [1, 0, 0], rotationY: 0, parent: 'cell', params: {} },
]
const lineDrive: SdkPart = {
  id: 'line', type: 'part', packageId: motor.id, position: [0, 0, 0], rotationY: 0,
  params: { command: 'Run', feedback: 'Turning' },
}

function editor(parts = equipment, packages = [eye, motor], program = '', scanMs = 25) {
  const store = new EditorStore()
  store.loadProject({
    version: PROJECT_VERSION, name: 'Factory', scene: { version: SCENE_VERSION, parts },
    packages, stProgram: program, stScanMs: scanMs,
  })
  return store
}

async function exported() {
  const author = editor()
  await attachMachine(author, 'cell', { source, name: 'Station' }, mapping)
  const bytes = await exportMachine(author.getState(), 'cell')
  clearPackages()
  return bytes
}

afterEach(() => clearPackages())

describe('machine PLC programs', () => {
  it('keeps 10,000-element I/O in a machine through attachment, export and import', async () => {
    const bank = buildPackage({ id: 'test.bank', name: 'Bank', geometry }, `
oip Memory {
  input eyes: [bool; 10000] = "Eye";
  output lamps: [bool; 10000] = "Lamp";
  for i in 0..len(eyes) { write lamps[i] = eyes[i]; }
}`)
    const part: SdkPart = { id: 'bank', type: 'part', packageId: bank.id, position: [0, 1, 0], rotationY: 0, params: {} }
    const store = editor([part], [bank])
    const state = store.getState()
    const signals = machineSignals(selectedMachine(state, 'bank'))
    const starter = starterProgram(state, 'bank', signals)
    expect(signals).toHaveLength(2)
    expect(starter.source).toContain('Eye : ARRAY[0..9999] OF BOOL;')
    expect(starter.source).toContain('Lamp : ARRAY[0..9999] OF BOOL;')
    const source = starter.source.replace('END_PROGRAM', 'Eye[9999] := TRUE;\nEND_PROGRAM')
    await expect(attachMachine(store, 'bank', { name: 'Station', source: source.replace('Lamp : ARRAY[0..9999]', 'Lamp : ARRAY[0..9998]') }, starter.mapping))
      .rejects.toThrow(/indices 0 through 9999/)
    await attachMachine(store, 'bank', { name: 'Station', source }, new Map(starter.mapping).set('Eye', 'eye'))
    expect((store.getState().scene.parts[0] as SdkPart).params).toEqual({ eyes: 'Station.Eye', lamps: 'Station.Lamp' })
    const bytes = await exportMachine(store.getState(), 'bank')
    await importMachine(store, bytes)
    expect((store.getState().scene.parts[1] as SdkPart).params).toEqual({ eyes: 'Station_2.Eye', lamps: 'Station_2.Lamp' })
    const result = runProjectTest(contacts, store.snapshotProject(), {
      duration: 0.2, checks: ['Station', 'Station_2'].map(name => ({ tag: name + '.Lamp[9999]', at: 0.1, equals: true })),
    })
    expect(result.checks).toHaveLength(2)
    expect(result.checks.filter(c => !c.ok)).toEqual([])
  })

  it.each(['literal', 'expression'])('checks %s array bounds for equipment outside a reassigned machine', async kind => {
    const bank = buildPackage({ id: 'test.remote', name: 'Remote', geometry }, `
oip Remote {
  input eyes: [bool; 32] = "Alpha::Main.Eye";
  output seen: bool = "Seen";
  write seen = eyes[31];
}`)
    const store = editor([
      createPart('group', 'cell', [0, 0, 0]),
      { id: 'remote', type: 'part', packageId: bank.id, position: [1, 1, 0], rotationY: 0, params: {} },
    ], [bank])
    const device = (name: string, last: number, first = 0) => ({
      name, scanMs: 10,
      source: kind === 'literal'
        ? `PROGRAM Test VAR_OUTPUT Eye : ARRAY[${first}..${last}] OF BOOL; END_VAR END_PROGRAM`
        : `PROGRAM Test
VAR CONSTANT FirstCell : INT := ${first}; MaxCells : INT := ${last + 1}; END_VAR
VAR_OUTPUT Eye : ARRAY[FirstCell..MaxCells-1] OF BOOL; END_VAR
END_PROGRAM`,
      tasks: [{ name: 'MainTask', intervalMs: 10, priority: 2 }],
      programs: [{ name: 'Main', type: 'Test', task: 'MainTask' }],
    })
    const devices = [device('Alpha', 63), device('Short', 30), device('Exact', 31), device('Offset', 32, 1)]
    store.commitProgram('Set up PLCs', { controller: { ...machineTable(store.getState()), devices } })
    await attachMachine(store, 'cell', { device: 'Alpha', local: 'Main', name: 'Station' }, new Map())
    const before = store.getState()
    expect(before.scene.parts[1]?.params).toMatchObject({ eyes: 'Station.Eye' })
    await expect(setMachinePlc(store, 'cell', 'Short', undefined, 'Main')).rejects.toThrow(/indices 0 through 31/)
    await expect(setMachinePlc(store, 'cell', 'Offset', undefined, 'Main')).rejects.toThrow(/Station.Eye/)
    expect(store.getState()).toBe(before)
    const checked = await setMachinePlc(store, 'cell', 'Exact', undefined, 'Main')
    expect(attachedProgram(store.getState(), 'cell')?.machinePlc).toBe('Exact')
    if (kind === 'literal') expect(checked).toBeUndefined()
    else {
      expect(checked?.arrayPorts).toContainEqual(expect.objectContaining({ name: 'Station.Eye', lo: 0, hi: 31 }))
      const pending = setMachinePlc(store, 'cell', 'Alpha', undefined, 'Main')
      store.loadStProgram(line)
      await expect(pending).rejects.toThrow(/changed/)
      expect(store.getState().stProgram).toBe(line)
    }
  })

  it('generates and maps 10,000 distinct signals sharing one leaf name', () => {
    const signals = Array.from({ length: 10_000 }, (_, i) => ({ tag: 'Cell' + i + '.Run', direction: 'output' as const }))
    const starter = starterProgram(editor().getState(), 'cell', signals)
    expect(starter.mapping.get('Cell9999.Run')).toBe('Run_10000')
    const vars = Array.from(starter.mapping.values(), name => ({ name, direction: 'output' as const }))
    const result = signalMapping(signals, vars, new Map(), starter.mapping)
    expect(result.size).toBe(10_000)
    expect(result.get('Cell9999.Run')).toBe('Run_10000')
    expect(result.get('Cell0.Run')).toBe('Run')
  })

  it('copies settings with the machine, follows port renames and undoes equipment removals', async () => {
    const author = editor()
    await attachMachine(author, 'cell', { source, name: 'Station' }, mapping)
    await saveMachinePort(author, 'cell', {
      name: 'Out', physical: { anchor: 'drive', direction: 'out', kind: 'conveyor', position: [0.5, 0, 0], rotation: [0, 0, 0] },
    })
    const table = author.getState().controller!
    author.commitProgram('Expose length', { controller: {
      ...table,
      programs: table.programs.map(p => p.machineRoot !== 'cell' ? p : {
        ...p, parameters: [{
          name: 'Length', kind: 'number', value: 1, default: 2, targets: [
            { kind: 'position', part: 'eye', axis: 'x', scale: -0.5, offset: 0 },
            { kind: 'port', port: 'Out', axis: 'x', scale: 0.5, offset: 0 },
          ],
        }],
      }),
    } })
    const bytes = await exportMachine(author.getState(), 'cell')
    const store = editor([], [])
    const first = await importMachine(store, bytes)
    const second = await importMachine(store, bytes)
    store.duplicateSelection()
    const third = store.getState().controller!.programs.at(-1)!
    expect(new Set([first.machineRoot, second.machineRoot, third.machineRoot]).size).toBe(3)
    for (const p of [first, second, third]) {
      const sensor = store.getState().scene.parts.find(part => part.parent === p.machineRoot && part.type === 'part' && part.packageId === eye.id)!
      expect(p.parameters![0]!.targets[0]).toMatchObject({ kind: 'position', part: sensor.id })
    }
    const root = second.machineRoot
    const current = () => attachedProgram(store.getState(), root)!.parameters
    await saveMachinePort(store, root, { ...second.ports![0]!, name: 'Dispatch' }, 'Out')
    expect(current()![0]!.targets[1]).toMatchObject({ port: 'Dispatch' })
    expect(first.parameters![0]!.targets[1]).toMatchObject({ port: 'Out' })
    removeMachinePort(store, root, 'Dispatch')
    expect(current()![0]!.targets).toHaveLength(1)
    const target = current()![0]!.targets[0]!
    if (target.kind !== 'position') throw new Error('Missing sensor position')
    store.select(target.part)
    store.deleteSelection()
    expect(current()).toBeUndefined()
    store.undo()
    expect(current()![0]!.targets).toEqual([target])
    detachMachine(store, root)
    expect(attachedProgram(store.getState(), root)).toBeUndefined()
    expect(attachedProgram(store.getState(), first.machineRoot)!.parameters).toEqual(first.parameters)
  })

  it('accepts the generated starter beside top-level line code without changing its bare variables', async () => {
    const top = 'VAR Run : BOOL; END_VAR\nRun := TRUE;'
    const store = editor([lineDrive, ...equipment], [eye, motor], top)
    const state = store.getState()
    const starter = starterProgram(state, 'cell', machineSignals(selectedMachine(state, 'cell')))
    await attachMachine(store, 'cell', { source: starter.source, name: 'Transfer_1' }, starter.mapping)
    expect(store.getState().scene.parts[0]).toEqual(lineDrive)
    expect(store.getState().stProgram).toContain(top)
    expect(store.getState().controller!.programs).toHaveLength(2)
    await expect(exportMachine(store.getState(), 'cell')).resolves.toBeInstanceOf(Uint8Array)
  })

  it('chooses a fresh instance when an existing part is waiting for the incoming name', async () => {
    const bytes = await exported()
    const drive = { ...lineDrive, params: { command: 'Station.Run', feedback: '' } }
    const store = editor([drive], [motor])
    const placed = await importMachine(store, bytes)
    expect(placed.name).toBe('Station_2')
    expect(store.getState().scene.parts[0]).toEqual(drive)
  })

  it('keeps the project PLC name free when a machine uses the same public instance name', async () => {
    const store = editor()
    const name = store.getState().externalPlc.mainName
    const p = await attachMachine(store, 'cell', { source, name }, mapping)
    expect(p.name).toBe(name)
    expect(p.machinePlc).toBe(name + '_2')
    await expect(setMachinePlc(store, 'cell', name.toLowerCase())).rejects.toThrow(/already exists/)
  })

  it('attaches a new program, qualifying even the default tag fields, in one undo step', async () => {
    const store = editor()
    const before = store.getState()
    const signals = machineSignals(selectedMachine(before, 'cell'))
    const starter = starterProgram(before, 'cell', signals)
    expect(starter.source).toContain('PROGRAM Transfer')
    expect(starter.mapping.get('Present')).toBe('Present')
    const attached = await attachMachine(store, 'cell', { source, name: 'Station' }, mapping)
    expect(attachedProgram(store.getState(), 'cell')).toEqual(attached)
    expect(store.getState().stProgram).toBe('')
    expect(store.getState().controller!.devices).toEqual([{
      name: 'Station', source, scanMs: 25, tasks: [{ name: 'MainTask', intervalMs: 25, priority: expect.any(Number) }],
      programs: [{ name: 'Main', type: 'Transfer', task: 'MainTask', binding: 'Station' }],
    }])
    expect(store.getState().scene.parts[1]!.params).toEqual({ tag: 'Station.Detect' })
    expect(store.getState().scene.parts[2]!.params).toEqual({ command: 'Station.Run', feedback: 'Station.Turning' })
    store.undo()
    expect(store.getState().scene).toEqual(before.scene)
    expect(store.getState().controller).toBeNull()
    expect(store.getState().stProgram).toBe('')
    store.redo()
    expect(attachedProgram(store.getState(), 'cell')).toEqual(attached)
    expect(store.getState().scene.parts[1]!.params).toEqual({ tag: 'Station.Detect' })
  })

  it('attaches an existing instance and detaches without deleting its source, schedule or wiring', async () => {
    const store = editor(equipment, [eye, motor], source)
    const table = machineTable(store.getState())
    const [instance] = availablePrograms(table)
    await attachMachine(store, 'cell', { existing: instance!.name }, mapping)
    const wired = store.getState()
    expect(wired.controller!.programs).toEqual([{ ...instance, machineRoot: 'cell', machinePlc: 'Transfer' }])
    expect(availablePrograms(wired.controller!)).toEqual([])
    await expect(attachMachine(store, 'eye', { source, name: 'Other' }, mapping)).rejects.toThrow(/overlap/)
    detachMachine(store, 'cell')
    const released = store.getState().controller!
    expect(released.programs).toEqual([])
    expect(availableDevicePrograms(released)).toEqual([{ device: 'Transfer', local: 'Main', type: 'Transfer', source }])
    expect(released.devices![0]!.tasks).toEqual(table.tasks)
    expect(store.getState().stProgram).toBe(source)
    expect(store.getState().scene.parts[1]!.params).toEqual({ tag: 'Transfer::Main.Detect' })
    expect(store.getState().scene.parts[2]!.params).toEqual({ command: 'Transfer::Main.Run', feedback: 'Transfer::Main.Turning' })
    expect(attachedProgram(store.getState(), 'cell')).toBeUndefined()
    store.undo()
    expect(attachedProgram(store.getState(), 'cell')).toEqual(wired.controller!.programs[0])
  })

  it('keeps two versions of the same PROGRAM and globals private to their PLCs through a group archive', async () => {
    const parts = [createPart('group', 'line', [0, 0, 0]), ...['a', 'b'].map((id) => ({ ...createPart('group', id, [0, 0, 0]), parent: 'line' }))]
    const store = editor(parts, [])
    const first = 'VAR_GLOBAL flag : BOOL := TRUE; END_VAR\nPROGRAM Motor VAR_EXTERNAL flag : BOOL; END_VAR VAR_OUTPUT Run : BOOL; END_VAR Run := flag; END_PROGRAM'
    const second = first.replace('Run := flag', 'Run := NOT flag')
    await attachMachine(store, 'a', { source: first, name: 'A' }, new Map())
    await attachMachine(store, 'b', { source: second, name: 'B' }, new Map())
    const before = store.getState()
    await expect(setMachinePlc(store, 'a', null)).rejects.toThrow(/VAR_EXTERNAL/)
    await expect(setMachinePlc(store, 'b', 'A')).rejects.toThrow(/VAR_EXTERNAL/)
    expect(store.getState()).toBe(before)
    const bytes = await exportMachine(before, 'line')
    const file = await readMachineFile(bytes)
    expect(file.source).toBe('')
    expect(file.controller.devices!.map((d) => d.source)).toEqual([first, second])
    await importMachine(store, bytes)
    const s = store.getState()
    expect(s.stProgram).toBe('')
    const devices = s.controller!.devices!
    expect(devices.map((d) => d.name)).toEqual(['A', 'B', 'A_2', 'B_2'])
    expect(devices.map((d) => d.programs)).toEqual(devices.map((d) => [{ name: 'Main', type: 'Motor', task: 'MainTask', binding: d.name }]))
    for (const p of s.controller!.programs.filter((p) => p.machineRoot)) {
      expect(deviceProgramSource(s, p)).toBe(p.name.startsWith('A') ? first : second)
    }
    const result = runProjectTest(contacts, store.snapshotProject(), {
      duration: 0.2, checks: devices.map(({ name }) => ({ tag: name + '.Run', at: 0.1, equals: name.startsWith('A') })),
    })
    expect(result.checks).toHaveLength(4)
    expect(result.checks.filter((c) => !c.ok)).toEqual([])
  })

  it('binds an existing PLC and carries its other tasks and local links through export, copy and deletion', async () => {
    const store = editor()
    const d = {
      name: 'Feeder', source: source + '\n\n' + line, scanMs: 10,
      tasks: [{ name: 'MainTask', intervalMs: 10, priority: 2 }, { name: 'Slow', intervalMs: 50, priority: 3 }],
      programs: [{ name: 'Main', type: 'Transfer', task: 'MainTask' }, { name: 'Control', type: 'Line', task: 'Slow' }],
      links: [{ from: 'Control.Run', to: 'Main.Go' }],
    }
    const other = { ...d, name: 'Standby' }
    store.commitProgram('Set up PLCs', { controller: { ...machineTable(store.getState()), devices: [d, other] } })
    const attached = await attachMachine(store, 'cell', { device: 'Feeder', local: 'Main', name: 'Station' }, mapping)
    expect(attached.machinePlc).toBe('Feeder')
    expect(availableDevicePrograms(store.getState().controller!).map((p) => p.device + '.' + p.local)).toEqual(['Feeder.Control', 'Standby.Main', 'Standby.Control'])
    const before = store.getState()
    await expect(setMachinePlc(store, 'cell', 'Standby', undefined, 'Control')).rejects.toThrow(/Detect|Turning/)
    expect(store.getState()).toBe(before)
    await setMachinePlc(store, 'cell', 'Standby', undefined, 'Main')
    const moved = store.getState().controller!
    expect(moved.devices![0]).toEqual(d)
    expect(moved.devices![1]!.programs[0]).toMatchObject({ name: 'Main', binding: 'Station' })
    const bytes = await exportMachine(store.getState(), 'cell')
    const file = await readMachineFile(bytes)
    expect(file.controller.devices).toEqual([moved.devices![1]])
    store.select('cell')
    store.duplicateSelection()
    const copy = store.getState().controller!.devices![2]!
    expect(copy).toEqual({ ...d, name: 'Standby_2', programs: [{ ...d.programs[0], binding: 'Station_2' }, d.programs[1]] })
    expect(copy.tasks).not.toBe(d.tasks)
    store.deleteSelection()
    expect(store.getState().controller!.devices![2]).toEqual({ ...d, name: 'Standby_2' })
    expect(store.getState().controller!.tasks).toEqual(moved.tasks)
    expect(store.getState().controller!.programs).toEqual(moved.programs)
    store.undo()
    expect(store.getState().controller!.devices![2]).toEqual(copy)
  })

  it('moves standalone part and network wiring with a binding and copies internal PLC endpoints', async () => {
    const makeDevice = (name: string) => ({
      name, scanMs: 10,
      source: [source, line, 'VAR_INPUT Permit, Mechanical : BOOL; END_VAR VAR_OUTPUT Heartbeat : BOOL; END_VAR Heartbeat := TRUE;'].join('\n\n'),
      tasks: [{ name: 'MainTask', intervalMs: 10, priority: 2 }],
      programs: [{ name: 'Main', type: 'Transfer', task: 'MainTask' }, { name: 'Control', type: 'Line', task: 'MainTask' }, { name: 'Monitor', task: 'MainTask' }],
    })
    const store = editor([
      createPart('group', 'pair', [0, 0, 0]),
      ...['a', 'b'].map((id) => ({ ...createPart('group', id, [0, 0, 0]), parent: 'pair' })),
      { ...lineDrive, id: 'first', parent: 'a', params: { command: 'Alpha::Main.Run', feedback: 'Alpha::Main.Turning' } },
      { ...lineDrive, id: 'second', parent: 'b', params: { command: 'Beta::Control.Run', feedback: 'Beta::Mechanical' } },
      { ...lineDrive, id: 'remote', params: { command: 'Alpha::Main.Run', feedback: 'Spare::Main.Turning' } },
    ])
    const links = [
      { from: 'Alpha::Control.Run', to: 'Beta::Main.Go' },
      { from: 'Alpha::Main.Done', to: 'Alpha::Control.Turning' },
      { from: 'Beta::Main.Run', to: 'Alpha::Permit' },
      { from: 'Alpha::Heartbeat', to: 'Beta::Control.Turning' },
      { from: 'Beta::Main.Done', to: 'Reserve::Main.Go' },
    ]
    const devices = ['Alpha', 'Beta', 'Reserve', 'Spare'].map(makeDevice)
    const numeric = makeDevice('Numeric')
    numeric.source = numeric.source.replace('Run, Done : BOOL', 'Run : BOOL; Done : INT').replace('Done := Turning', 'Done := 1')
    devices.push(numeric)
    store.commitProgram('Independent PLCs', { controller: { ...machineTable(store.getState()), devices, links } })
    const before = store.getState()
    await attachMachine(store, 'a', { device: 'Alpha', local: 'Main', name: 'Station' }, new Map())
    expect(store.getState().scene.parts[3]!.params).toEqual({ command: 'Station.Run', feedback: 'Station.Turning' })
    expect(store.getState().scene.parts[5]!.params).toEqual({ command: 'Station.Run', feedback: 'Spare::Main.Turning' })
    expect(store.getState().controller!.links![1]).toEqual({ from: 'Station.Done', to: 'Alpha::Control.Turning' })
    detachMachine(store, 'a')
    expect(store.getState().controller).toEqual(before.controller)
    expect(store.getState().scene).toEqual(before.scene)
    store.undo()
    await attachMachine(store, 'b', { device: 'Beta', local: 'Main', name: 'Destination' }, new Map())
    const attached = store.getState()
    expect(attached.scene.parts[4]).toEqual(before.scene.parts[4])
    expect((await inspectMachines(attached)).issues).toEqual([])
    await expect(setMachinePlc(store, 'a', 'Spare', undefined, 'Main')).rejects.toThrow(/Station.Turning/)
    await expect(setMachinePlc(store, 'a', 'Numeric', undefined, 'Main')).rejects.toThrow(/Station.Done/)
    expect(store.getState()).toBe(attached)
    await setMachinePlc(store, 'a', 'Reserve', undefined, 'Main')
    expect(store.getState().controller!.links!.at(-1)).toEqual({ from: 'Destination.Done', to: 'Station.Go' })
    expect((await inspectMachines(store.getState())).issues).toEqual([])
    store.undo()
    const file = await exportMachine(attached, 'pair')
    const decoded = await readMachineFile(file)
    expect(decoded.controller.links).toHaveLength(4)
    expect(decoded.controller.devices!.map((d) => d.name)).toEqual(['Alpha', 'Beta'])
    const copyLinks = [
      { from: 'Alpha_2::Control.Run', to: 'Destination_2.Go' },
      { from: 'Station_2.Done', to: 'Alpha_2::Control.Turning' },
      { from: 'Destination_2.Run', to: 'Alpha_2::Permit' },
      { from: 'Alpha_2::Heartbeat', to: 'Beta_2::Control.Turning' },
    ]
    await importMachine(store, file)
    expect(store.getState().controller!.links!.slice(5)).toEqual(copyLinks)
    expect(store.getState().scene.parts.at(-1)!.params).toEqual({ command: 'Beta_2::Control.Run', feedback: 'Beta_2::Mechanical' })
    expect((await inspectMachines(store.getState())).issues).toEqual([])
    const run = runProjectTest(contacts, store.snapshotProject(), {
      duration: 0.2, checks: ['Destination_2.Run', 'Alpha_2::Permit', 'Beta_2::Control.Turning'].map((tag) => ({ tag, at: 0.15, equals: true })),
    })
    expect(run.checks).toHaveLength(3)
    expect(run.checks.filter((c) => !c.ok)).toEqual([])
    store.undo()
    store.select('pair')
    store.duplicateSelection()
    expect(store.getState().controller!.links!.slice(5)).toEqual(copyLinks)
    expect(store.getState().scene.parts.at(-1)!.params).toEqual({ command: 'Beta_2::Control.Run', feedback: 'Beta_2::Mechanical' })
    store.undo()
    store.select('a')
    store.duplicateSelection()
    expect(store.getState().controller!.links!.slice(5)).toEqual([copyLinks[1]])
  })

  it('inserts two copies into a line, preserves its bare I/O and scans each machine with independent state', async () => {
    const bytes = await exported()
    const store = editor([lineDrive], [motor], line, 10)
    expect(getPackage(eye.id)).toBeUndefined()
    const first = await importMachine(store, bytes)
    expect(store.getState().scene.parts[0]!.params).toEqual({ command: 'Line.Run', feedback: 'Line.Turning' })
    expect(store.getState().userPackages.map((pkg) => pkg.id).sort()).toEqual([eye.id, motor.id])
    const once = store.getState()
    const second = await importMachine(store, bytes)
    const twice = store.getState()
    expect(second.name).not.toBe(first.name)
    expect(second.machineRoot).not.toBe(first.machineRoot)
    expect(twice.stProgram).toContain(line)
    expect(twice.stProgram).toBe(once.stProgram)
    expect(twice.controller!.tasks.map((task) => task.intervalMs)).toEqual([10, 25, 25])
    expect(first.machinePlc).toBe('Station')
    expect(second.machinePlc).toBe('Station_2')
    expect(second.task).not.toBe(first.task)
    expect(twice.controller!.programs.map((p) => p.type)).toEqual(['Line', 'Transfer', 'Transfer'])
    expect(twice.scene.parts).toHaveLength(7)
    store.undo()
    expect(store.getState().scene).toEqual(once.scene)
    expect(store.getState().controller).toEqual(once.controller)
    store.undo()
    expect(store.getState().scene.parts).toEqual([lineDrive])
    expect(store.getState().controller).toBeNull()
    expect(store.getState().stProgram).toBe(line)
    store.redo()
    store.redo()
    expect(store.getState().controller).toEqual(twice.controller)
    expect(store.getState().scene).toEqual(twice.scene)

    // A pulse goes to just one sensor. Both are off by the time we read back the motors.
    const sensor = twice.scene.parts.find((p) => p.parent === first.machineRoot && p.type === 'part' && p.packageId === eye.id)!
    const result = runProjectTest(contacts, store.snapshotProject(), {
      duration: 0.5,
      faults: [{ at: 0.1, until: 0.2, kind: 'sensorStuck', part: sensor.id, value: true }],
      checks: [
        { tag: 'Line.Turning', at: 0.4, equals: true },
        { tag: first.name + '.Detect', at: 0.4, equals: false },
        { tag: first.name + '.Turning', at: 0.4, equals: true },
        { tag: second.name + '.Turning', at: 0.4, equals: false },
      ],
    })
    expect(result.checks).toHaveLength(4)
    expect(result.checks.filter((c) => !c.ok)).toEqual([])
  })

  it('keeps legacy projects on the project PLC and gives legacy machine imports an independent PLC', async () => {
    const parts = [createPart('group', 'cell', [0, 0, 0])]
    const legacy = await writeMachineFile(parts, [], source, 'Transfer', 'Station', 25)
    const store = editor([], [])
    const imported = await importMachine(store, legacy)
    expect(imported.machinePlc).toBe('Station')
    await setMachinePlc(store, imported.machineRoot, null)
    const bytes = await exportMachine(store.getState(), imported.machineRoot)
    const second = await importMachine(store, bytes)
    expect(second.machinePlc).toBeNull()
    expect(second.name).toBe('Station_2')
    const existing = editor(parts, [], source)
    const table = machineTable(existing.getState())
    existing.commitProgram('Legacy machine', { controller: { ...table, programs: [{ ...table.programs[0]!, machineRoot: 'cell' }] } })
    expect(attachedProgram(existing.getState(), 'cell')?.machinePlc).toBeUndefined()
    await setMachinePlc(existing, 'cell', 'Separate')
    expect(attachedProgram(existing.getState(), 'cell')?.machinePlc).toBe('Separate')
    existing.undo()
    expect(attachedProgram(existing.getState(), 'cell')?.machinePlc).toBeUndefined()
  })

  it('keeps explicitly shared controllers inside a copied group and never joins an existing PLC by accident', async () => {
    const parts = [createPart('group', 'line', [0, 0, 0]), ...['a', 'b'].map((id) => ({ ...createPart('group', id, [0, 0, 0]), parent: 'line' }))]
    const store = editor(parts, [])
    for (const name of ['a', 'b']) await attachMachine(store, name, { source, name }, new Map())
    await expect(setMachinePlc(store, 'a', 'bad name')).rejects.toThrow(/PLC name/)
    const name = 'A'.repeat(32)
    await setMachinePlc(store, 'a', name)
    await setMachinePlc(store, 'b', name.toLowerCase())
    expect(attachedProgram(store.getState(), 'b')!.machinePlc).toBe(name)
    const next = freshMachinePlc(machineTable(store.getState()), name)
    expect(next).toBe('A'.repeat(30) + '_2')
    await connectPorts(store, [{ from: 'a.Done', to: 'b.Go' }])
    const single = await readMachineFile(await exportMachine(store.getState(), 'a'))
    expect(single.controller.devices).toHaveLength(1)
    expect(single.controller.devices![0]!.programs.map((p) => p.binding)).toEqual(['a', undefined])
    expect(single.controller.links).toBeUndefined()
    const bytes = await exportMachine(store.getState(), 'line')
    await importMachine(store, bytes)
    const state = store.getState()
    expect(state.controller?.programs.slice(-2).map((p) => p.machinePlc)).toEqual([next, next])
    expect(state.controller?.links?.at(-1)).toEqual({ from: 'a_2.Done', to: 'b_2.Go' })
    store.duplicateSelection()
    const after = store.getState().controller!
    const third = freshMachinePlc(state.controller!, name)
    expect(after.programs.slice(-2).map((p) => p.machinePlc)).toEqual([third, third])
    expect(after.links?.at(-1)).toEqual({ from: 'a_3.Done', to: 'b_3.Go' })
  })

  it('exports and imports a multi-PLC machine with its internal ports, wiring and latency in one edit', async () => {
    const parts = [
      createPart('group', 'pair', [0, 0, 0]),
      { ...createPart('group', 'relay', [0, 0, 0]), parent: 'pair' },
      ...equipment.map((p) => p.id === 'cell' ? { ...p, parent: 'pair' } : p),
      createPart('group', 'extra', [0, 0, 4]),
    ]
    const store = editor(parts)
    await attachMachine(store, 'cell', { source, name: 'Station' }, mapping)
    await attachMachine(store, 'relay', { source: line, name: 'Request' }, new Map())
    await attachMachine(store, 'extra', { source, name: 'Other' }, new Map())
    await saveMachinePort(store, 'cell', { name: 'Control', signals: [{ name: 'Enable', variable: 'Go' }] })
    await saveMachinePort(store, 'relay', { name: 'Control', signals: [{ name: 'Enable', variable: 'Run' }] })
    const origin = await connectMachines(store, {
      a: { root: 'relay', port: 'Control' }, b: { root: 'cell', port: 'Control' }, physical: false, logical: true, delayMs: 25,
    })
    await connectPorts(store, [...store.getState().controller!.links!, { from: 'Station.Done', to: 'Other.Go' }])
    await expect(setMachinePlc(store, 'cell', 'Request')).rejects.toThrow(/delay/i)
    expect(isMachineGroup(store.getState(), 'pair')).toBe(true)
    const bytes = await exportMachine(store.getState(), 'pair')
    const file = await readMachineFile(bytes)
    expect(file.controller.programs.map((p) => p.name)).toEqual(['Station', 'Request'])
    expect(file.controller.links).toEqual([{ from: 'Request.Run', to: 'Station.Go', connection: origin.id }])
    const before = store.getState()
    const first = await importMachine(store, bytes)
    const state = store.getState()
    expect(isMachineGroup(state, state.selectedIds[0]!)).toBe(true)
    const second = state.controller!.programs.at(-1)!
    expect(first.machinePlc).toBe('Station_2')
    expect(second.machinePlc).toBe('Request_2')
    const connection = state.controller!.connections!.at(-1)!
    expect(connection).toMatchObject({ delayMs: 25, a: { root: second.machineRoot }, b: { root: first.machineRoot } })
    expect(connection.id).not.toBe(origin.id)
    expect(state.controller!.links!.at(-1)).toEqual({ from: 'Request_2.Run', to: 'Station_2.Go', connection: connection.id })
    expect((await inspectMachines(state)).issues).toEqual([])
    expect(state.scene.parts.some((p) => p.parent === first.machineRoot && p.type === 'part' && p.params.command === 'Station_2.Run')).toBe(true)
    store.duplicateSelection()
    expect(store.getState().controller!.connections!.at(-1)).toMatchObject({ delayMs: 25, id: 'join-3' })
    expect(store.getState().controller!.links!.at(-1)).toEqual({ from: 'Request_3.Run', to: 'Station_3.Go', connection: 'join-3' })
    store.undo()
    store.undo()
    expect(store.getState().controller).toEqual(before.controller)
    expect(store.getState().scene).toEqual(before.scene)
  })

  it('relays an exposed output into the other machine and leaves the line link behind on re-export', async () => {
    const bytes = await exported()
    const store = editor([], [])
    const a = await importMachine(store, bytes)
    const b = await importMachine(store, bytes)
    const links = [{ from: a.name + '.Done', to: b.name + '.Go' }]
    await connectPorts(store, links)
    await expect(connectPorts(store, [{ from: a.name + '.Done', to: b.name + '.Turning' }])).rejects.toThrow(/already writes/)
    expect(store.getState().controller?.links).toEqual(links)
    const opened = validateProject(JSON.parse(serializeProject(store.snapshotProject())))
    if (!opened.ok) throw new Error(opened.errors.join('\n'))
    const reloaded = new EditorStore()
    reloaded.loadProject(opened.project)
    expect(attachedProgram(reloaded.getState(), b.machineRoot)).toEqual(b)
    const sensor = opened.project.scene.parts.find((p) => p.parent === a.machineRoot && p.type === 'part' && p.packageId === eye.id)!
    const result = runProjectTest(contacts, reloaded.snapshotProject(), {
      duration: 0.5,
      faults: [{ at: 0.1, until: 0.2, kind: 'sensorStuck', part: sensor.id, value: true }],
      checks: [
        { tag: b.name + '.Turning', at: 0.05, equals: false },
        { tag: a.name + '.Done', at: 0.4, equals: true },
        { tag: b.name + '.Go', at: 0.4, equals: true },
        { tag: b.name + '.Turning', at: 0.4, equals: true },
      ],
    })
    expect(result.checks).toHaveLength(4)
    expect(result.checks.filter((c) => !c.ok)).toEqual([])
    const reexport = await exportMachine(reloaded.getState(), a.machineRoot)
    await importMachine(reloaded, reexport)
    expect(reloaded.getState().controller!.links).toEqual(links)
  })

  it('keeps edits made while an import checks the machine', async () => {
    const bytes = await exported()
    const destination = editor([lineDrive], [motor], line)
    const pending = importMachine(destination, bytes)
    const newer = line.replace('Run := TRUE', 'Run := FALSE')
    destination.loadStProgram(newer)
    await expect(pending).rejects.toThrow(/changed/)
    expect(destination.getState().stProgram).toBe(newer)
    expect(destination.getState().scene.parts).toEqual([lineDrive])
    expect(getPackage(eye.id)).toBeUndefined()
  })

  it('imports the version a machine carries after the app updates that part, unless the line uses the new one', async () => {
    const bytes = await exported()
    const updated = { ...motor, name: 'Updated motor' }
    registerPackage(updated, true)
    const empty = editor([], [])
    await importMachine(empty, bytes)
    expect(empty.getState().userPackages.find((p) => p.id === motor.id)?.name).toBe('Motor')
    expect(getPackage(motor.id)?.name).toBe('Motor')
    await importMachine(empty, bytes)

    clearPackages()
    registerPackage(updated, true)
    const placed = editor([lineDrive], [], line)
    const before = placed.getState()
    await expect(importMachine(placed, bytes)).rejects.toThrow(/test.motor/)
    expect(placed.getState()).toBe(before)
    expect(getPackage(motor.id)?.name).toBe('Updated motor')
  })

  it('leaves the line and its library untouched on part, program or mapping conflicts', async () => {
    const bytes = await exported()
    const other = { ...motor, name: 'Different motor' }
    const destination = editor([lineDrive], [other], line)
    const before = destination.getState()
    await expect(importMachine(destination, bytes)).rejects.toThrow(/test.motor/)
    expect(destination.getState()).toBe(before)
    expect(getPackage(eye.id)).toBeUndefined()
    const different = source.replace('Run := Latched', 'Run := FALSE')
    const clash = editor([lineDrive], [motor], different)
    const placed = await importMachine(clash, bytes)
    const state = clash.getState()
    expect(state.stProgram).toBe(different)
    expect(deviceProgramSource(state, placed)).toBe(source)
    await expect(setMachinePlc(clash, placed.machineRoot, null)).rejects.toThrow(/Transfer/)
    expect(clash.getState()).toBe(state)
    const author = editor()
    await expect(attachMachine(author, 'cell', { source, name: 'Station' }, new Map())).rejects.toThrow(/Present/)
    expect(author.getState().controller).toBeNull()
    expect(author.getState().scene.parts).toEqual(equipment)
  })
})

describe('machine array ports and indexed settings', () => {
  it('authors indexed settings and a port-only transfer and round-trips the folder', async () => {
    const store = new EditorStore()
    store.loadProject(networkArrays())
    const state = store.getState()
    const surface = await projectPorts(state)
    const west = machineVariables(surface, 'West.', new Set(['West.Rx[-1]']))
    expect(west.find(v => v.direction === 'input')?.name).toBe('Rx[0]')
    const settings = machineParameterOptions(state, 'cellWest', { surface })
    expect(settings.filter(o => o.array)).toMatchObject([{ target: { variable: 'Rx[0]' }, integer: true }])
    await configureMachine(store, 'cellWest', { Bias: 99 })
    const parameter = (variable: string) => ({
      name: 'Offset', kind: 'number' as const, default: 1, value: 2,
      targets: [{ kind: 'plc' as const, variable }],
    })
    const current = store.getState()
    for (const variable of ['Rx[-1]', 'Rx[65536]', 'Rx[65537]', 'Rx[-2]', 'Rx[01]', 'Tx[1]']) {
      await expect(saveMachineParameter(store, 'cellWest', parameter(variable))).rejects.toThrow()
      expect(store.getState()).toBe(current)
    }
    await saveMachineParameter(store, 'cellWest', parameter('Rx[65535]'))
    await connectPorts(store, [])
    await saveMachinePort(store, 'cellWest', { name: 'Send', signals: [{ name: 'Data', variable: 'Tx[65536]' }] })
    await saveMachinePort(store, 'cellEast', { name: 'Receive', signals: [{ name: 'Data', variable: 'Rx[-1]' }] })
    await connectMachines(store, {
      a: { root: 'cellWest', port: 'Send' }, b: { root: 'cellEast', port: 'Receive' }, logical: true, physical: false,
    })
    const loaded = folderFilesToProject(projectToFolderFiles(store.snapshotProject(), FOLDER_OPTIONS))
    if (!loaded.ok) throw Error(loaded.errors.join('\n'))
    store.loadProject(loaded.project)
    const report = await inspectMachines(store.getState())
    expect(report.issues).toEqual([])
    expect(report.links).toEqual([{ from: 'West.Tx[65536]', to: 'East.Rx[-1]', connection: 'join-1' }])
    expect(report.machines[0]?.arrays).toContainEqual({ name: 'Tx', dir: 'out', type: 'DINT', lo: -1, hi: 65536 })
    expect(report.machines[0]?.parameters).toMatchObject([
      { name: 'Bias', value: 99, targets: [{ variable: 'Rx[65536]' }] },
      { name: 'Offset', value: 2, targets: [{ variable: 'Rx[65535]' }] },
    ])
    expect(report.machines[1]?.parameters?.[0]?.value).toBe(7)
  })

  it('checks network-only and fixed cells when assigning another local machine program', async () => {
    const project = networkArrays()
    const devices = project.controller!.devices!
    const station = devices[0]!
    for (const [name, low, high] of [['Short', -1, 65535], ['MissingLow', 0, 65536], ['Good', -1, 65536]] as const) {
      devices.push({
        ...station, name, programs: [{ name: 'Main', type: 'Station', task: 'Cycle' }],
        source: `PROGRAM Station
        VAR_INPUT Rx : ARRAY[${low}..${high}] OF DINT; END_VAR
        VAR_OUTPUT Tx : ARRAY[1..65536] OF DINT; Result : DINT; END_VAR
      END_PROGRAM`,
      })
    }
    const store = new EditorStore()
    store.loadProject(project)
    const original = store.getState()
    for (const name of ['Short', 'MissingLow']) {
      await expect(setMachinePlc(store, 'cellWest', name, undefined, 'Main')).rejects.toThrow(/West\.Rx/)
      expect(store.getState()).toBe(original)
    }
    await setMachinePlc(store, 'cellWest', 'Good', undefined, 'Main')
    const report = await inspectMachines(store.getState())
    expect(report.issues).toEqual([])
    expect(report.machines[0]?.machinePlc).toBe('Good')
    expect(report.links).toEqual(project.controller!.links)
  })
})
