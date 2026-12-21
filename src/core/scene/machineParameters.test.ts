import { describe, expect, it } from 'vitest'
import { validateController, type Controller, type MachineParameter, type MachinePort } from '../controller'
import { emptyProject, PARAMETER_PROJECT_VERSION, projectFormat, PROJECT_VERSION, serializeProject, validateProject } from '../project/project'
import { folderFilesToProject, projectToFolderFiles } from '../project/projectFolder'
import { machineTargetErrors } from './machineParameters'
import { withoutMachineParts } from './machineReferences'
import { createPart } from './scene'

const ports: MachinePort[] = [{
  name: 'Outfeed',
  physical: { kind: 'conveyor', anchor: 'drive', direction: 'out', position: [2, 0, 0], rotation: [0, 0, 0] },
}]
const length: MachineParameter = {
  name: 'Bed length', kind: 'number', value: 4, default: 3, unit: 'm', min: 1, max: 8,
  targets: [
    { kind: 'position', part: 'eye', axis: 'x', scale: 0.5, offset: -0.1 },
    { kind: 'port', port: 'Outfeed', axis: 'x', scale: 0.5, offset: 0 },
    { kind: 'part', part: 'drive', key: 'lengths', row: 0, column: 0 },
    { kind: 'part', part: 'drive', key: 'lengths', row: 1, column: 0, scale: 0.5 },
  ],
}
const auto: MachineParameter = {
  name: 'Automatic', kind: 'boolean', value: true, default: false, targets: [{ kind: 'plc', variable: 'Auto' }],
}
const program = { name: 'Feed', type: 'Belt', machineRoot: 'cell', ports }
const table: Controller = { tasks: [], programs: [{ ...program, parameters: [length, auto] }] }
const parts = [
  createPart('group', 'cell', [0, 0, 0]),
  { ...createPart('group', 'drive', [0, 0, 0]), parent: 'cell' },
  { ...createPart('group', 'eye', [1.9, 0, 0]), parent: 'drive' },
]

describe('exposed machine parameters', () => {
  it('retains settings, target cells and author defaults in the project document and folder', () => {
    const project = emptyProject()
    project.stProgram = 'PROGRAM Belt VAR_INPUT Auto : BOOL; END_VAR END_PROGRAM'
    project.scene.parts = parts
    project.controller = table
    expect(projectFormat(table)).toBe(PARAMETER_PROJECT_VERSION)
    expect(projectFormat({ tasks: [], programs: [program] })).toBe(PROJECT_VERSION)
    const doc = JSON.parse(serializeProject(project))
    expect(doc.version).toBe(PARAMETER_PROJECT_VERSION)
    expect(validateProject(doc)).toMatchObject({ ok: true, project: { controller: table } })
    expect(folderFilesToProject(projectToFolderFiles(project))).toMatchObject({ ok: true, project: { controller: table } })
    const read = validateController(table)
    expect(read).toEqual({ ok: true, controller: table })
    if (read.ok) expect(read.controller.programs[0]!.parameters![0]!.targets[0]).not.toBe(length.targets[0])
  })

  it('rejects conflicting targets, invalid bounds, choices, identifiers and transforms', () => {
    const valid = (...parameters: unknown[]) => validateController({ programs: [{ ...program, parameters }] }).ok
    for (const patch of [
      { name: ' ' }, { kind: 'script' }, { value: true }, { value: Infinity }, { default: NaN },
      { min: 3.1 }, { max: 3.9 }, { min: '1' }, { targets: [] }, { targets: 'length' }, { unit: 7 },
    ]) expect(valid({ ...length, ...patch })).toBe(false)
    for (const target of [
      { ...length.targets[1], port: 'Absent' }, { ...length.targets[2], column: -1 },
      { ...length.targets[2], row: undefined }, { ...length.targets[2], key: '__proto__' },
      { ...length.targets[2], scale: Infinity }, { ...length.targets[2], scale: Number.MAX_VALUE },
      { kind: 'plc', variable: 'Another.Auto' }, { ...length.targets[0], axis: 'u' }, null,
    ]) expect(valid({ ...length, targets: [target] })).toBe(false)
    expect(valid(auto, { ...length, name: 'automatic' })).toBe(false)
    expect(valid(auto, { ...auto, name: 'Manual', targets: [{ kind: 'plc', variable: 'AUTO' }] })).toBe(false)
    expect(valid({ ...auto, targets: [length.targets[0]] })).toBe(false)
    const mode = { ...auto, kind: 'enum', value: 'Slow', default: 'Fast', choices: ['Fast', 'Slow'] }
    expect(valid(mode)).toBe(true)
    expect(valid({ ...mode, default: 'Other' })).toBe(false)
    expect(valid({ ...mode, choices: ['Slow', 'Fast', 'Fast'] })).toBe(false)
    expect(valid({ ...mode, kind: 'product', choices: undefined })).toBe(false)
    expect(validateController({ programs: [{ name: 'Feed', type: 'Belt', parameters: [auto] }] }).ok).toBe(false)
  })

  it('checks target ownership and drops only settings with no surviving targets', () => {
    expect(machineTargetErrors(table, parts)).toEqual([])
    expect(machineTargetErrors(table, parts.map(p => p.id === 'eye' ? { ...p, parent: undefined } : p)).join()).toContain('eye')
    const unchanged = withoutMachineParts(table, new Set(['other']))
    expect(unchanged).toBe(table)
    const noSensor = withoutMachineParts(table, new Set(['eye']))
    expect(noSensor.programs[0]!.parameters).toEqual([{ ...length, targets: length.targets.slice(1) }, auto])
    const noBelt = withoutMachineParts(noSensor, new Set(['drive']))
    expect(noBelt.programs[0]!.ports).toBeUndefined()
    expect(noBelt.programs[0]!.parameters).toEqual([auto])
    expect(table.programs[0]!.parameters).toEqual([length, auto])
  })
})
