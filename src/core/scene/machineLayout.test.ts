import { describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT, type PartPackage } from '../parts/partPackage'
import { getPackage, registryRevision, withProbePackage } from '../parts/partRegistry'
import type { PartInstance } from '../types'
import { cloneMachine, machineParts, machineSignals, machineTagNames, wireMachine } from './machineLayout'
import { createPart, createSdkPart, defaultBuilding } from './scene'

const device: PartPackage = {
  format: PACKAGE_FORMAT,
  id: 'test.machine-device',
  name: 'Device',
  geometry: { kind: 'drawn', bounds: { length: 6, width: 2, top: 1, centerX: 3 } },
  behavior: 'definePart({ step() {} })',
  params: {
    motor: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'A.Run' },
    eye: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
    speed: { type: 'tag', dir: 'in', stType: 'REAL', default: '' },
    interlock: { type: 'partRef', default: 'drive' },
    label: { type: 'string', default: 'A.Run' },
  },
}

function machine(): PartInstance[] {
  const group = { ...createPart('group', 'cell', [3, 0, 0]), parent: 'line', name: 'Station' }
  const drive = createSdkPart(device, 'drive', [0, 1, 0])
  drive.parent = group.id
  drive.params.interlock = ''
  delete drive.params.motor
  const sensor = createSdkPart(device, 'sensor', [3, 2, 1], Math.PI / 2)
  sensor.parent = drive.id
  sensor.params.eye = 'A.Eye'
  sensor.params.motor = ''
  delete sensor.params.interlock
  return [sensor, group, drive]
}

describe('machine layout', () => {
  it('maps shared array prefixes once at their largest length and rejects a scalar with the same base', () => {
    const bank: PartPackage = {
      ...device,
      params: {
        all: { type: 'tag', dir: 'in', stType: 'BOOL', length: 10000, default: 'Gates' },
        row: { type: 'tag', dir: 'in', stType: 'BOOL', length: 16, default: 'Gates' },
        single: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
      },
    }
    const part = createSdkPart(bank, 'bank', [0, 1, 0])
    expect(machineSignals([part], [bank])).toEqual([{ tag: 'Gates', direction: 'output', stType: 'BOOL', length: 10000 }])
    part.params.single = 'gates'
    expect(() => machineSignals([part], [bank])).toThrow(/both a scalar and an array/)
  })

  it('detaches the root, keeps descendants in scene order, and leaves the original alone', () => {
    const parts = [createPart('group', 'line', [0, 0, 0]), ...machine()]
    const copy = machineParts(parts, 'cell', [device])
    expect(copy.map((p) => p.id)).toEqual(['sensor', 'cell', 'drive'])
    expect(copy.map((p) => p.parent)).toEqual(['drive', undefined, 'cell'])
    expect(parts[2]!.parent).toBe('line')
    expect(copy[0]!.params).not.toBe(parts[1]!.params)
  })

  it('refuses an external interlock even when its id matches a part in the receiving line', () => {
    const parts = machine()
    expect(() => machineParts(parts, 'sensor', [device])).toThrow(/sensor.interlock.*drive.*outside/)
    expect(() => cloneMachine(parts, 'sensor', parts, [device])).toThrow(/outside/)
  })

  it('refuses a missing or ambiguous root, a cyclic subtree and the building', () => {
    const part = createPart('group', 'g', [0, 0, 0])
    expect(() => machineParts([part], 'absent')).toThrow(/absent/)
    expect(() => machineParts([part, part], part.id)).toThrow(/Duplicate/)
    expect(() => machineParts([{ ...part, parent: part.id }], part.id)).toThrow(/cycle/)
    expect(() => machineParts([defaultBuilding('hall')], 'hall')).toThrow(/building/)
  })

  it('places two independent copies using the full rotated bounds and remaps parent and default references', () => {
    const parts = machine()
    const before = registryRevision()
    const first = cloneMachine(parts, 'cell', [defaultBuilding()], [device])
    const second = cloneMachine(parts, 'cell', first.parts, [device])
    const all = [...parts, ...first.parts, ...second.parts]
    expect(new Set(all.map((p) => p.id)).size).toBe(all.length)
    for (const { parts: copy, root } of [first, second]) {
      const [sensor, group, drive] = copy
      expect(group!.id).toBe(root)
      expect(group!.parent).toBeUndefined()
      expect(drive!.parent).toBe(root)
      expect(sensor!.parent).toBe(drive!.id)
      expect(sensor!.params).toMatchObject({ interlock: drive!.id })
      expect(drive!.params).toMatchObject({ interlock: '' })
      expect(sensor!.position).toEqual([drive!.position[0] + 3, 2, 1])
      expect(sensor!.rotationY).toBe(Math.PI / 2)
    }
    expect(first.parts[2]!.position).toEqual([0, 1, 0])
    expect(second.parts[2]!.position[0]).toBeCloseTo(6.5)
    expect(second.parts[1]!.name).toBe('Station 2')
    expect(parts).toEqual(machine())
    expect(getPackage(device.id)).toBeUndefined()
    expect(registryRevision()).toBe(before)
  })
})

describe('machine I/O', () => {
  it('reports each tag once in PLC direction, with a sensor taking precedence over a reader', () => {
    const part = createSdkPart(device, 'a', [0, 0, 0])
    const reader = createSdkPart(device, 'b', [0, 0, 0])
    reader.params.motor = 'a.eye'
    part.params.eye = 'A.Eye'
    part.params.speed = 'A.Speed'
    delete part.params.motor
    expect(machineSignals([reader, part], [device])).toEqual([
      { tag: 'a.eye', direction: 'input', stType: 'BOOL' },
      { tag: 'A.Run', direction: 'output', stType: 'BOOL' },
      { tag: 'A.Speed', direction: 'output', stType: 'REAL' },
    ])
  })

  it('rewires whole tag fields, including defaults and readouts, without touching text, refs or unbound fields', () => {
    const parts = machine()
    const note = createPart('annotation', 'readout', [0, 1, 0])
    if (note.type !== 'annotation') throw new Error('Expected an annotation')
    note.params.tag = 'A.RUN'
    const copy = wireMachine([...parts, note], new Map([['a.run', 'B.Run'], ['Run', 'Other'], ['Label', 'Unused']]), [device])
    expect(copy[0]!.params).toMatchObject({ eye: 'A.Eye', motor: '' })
    expect(copy[2]!.params).toMatchObject({ motor: 'B.Run', label: 'A.Run', interlock: '' })
    expect(copy[3]!.params).toMatchObject({ tag: 'B.Run' })
    expect(parts).toEqual(machine())
    expect(note.params.tag).toBe('A.RUN')
  })

  it('reads registered parts and applies a swap only once, even to fields on the same part', () => {
    withProbePackage(device, (pkg) => {
      const part = createSdkPart(pkg, 'drive', [0, 0, 0])
      part.params.eye = 'A.Eye'
      const copy = wireMachine([part], new Map([['A.Eye', 'A.Run'], ['A.Run', 'A.Eye']]))
      expect(copy[0]!.params).toMatchObject({ motor: 'A.Eye', eye: 'A.Run' })
    })
  })

  it('reports missing definitions, inconsistent tag types and ambiguous mappings', () => {
    const part = createSdkPart(device, 'drive', [0, 0, 0])
    expect(() => wireMachine([part], new Map())).toThrow(/test.machine-device/)
    part.params.speed = 'A.RUN'
    expect(() => machineSignals([part], [device])).toThrow(/conflicting types/)
    expect(() => wireMachine([part], new Map([['A.Run', 'X'], ['a.RUN', 'Y']]), [device])).toThrow(/two different mappings/)
  })

  it('refuses two sensors writing to the same input, even with different capitalization', () => {
    const parts = ['first', 'second'].map((id) => createSdkPart(device, id, [0, 0, 0]))
    parts[0]!.params.eye = 'Present'
    parts[1]!.params.eye = 'present'
    expect(() => machineSignals(parts, [device])).toThrow(/more than one part signal/i)
  })

  it('reserves a legacy tag name even if its direction is unknown', () => {
    const old: PartPackage = { ...device, params: { run: { type: 'tag', default: 'Feed.Run' } } }
    const part = createSdkPart(old, 'drive', [0, 0, 0])
    expect(machineTagNames([part], [old])).toEqual(['Feed.Run'])
    expect(() => machineSignals([part], [old])).toThrow(/direction/)
  })
})
