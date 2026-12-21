import { beforeAll, describe, expect, it } from 'vitest'
import { createPart, createSdkPart } from '../../../core/scene/scene'
import { PACKAGE_FORMAT, type PartPackage } from '../../../core/parts/partPackage'
import { clearPackages, getPackage, withProbePackage } from '../../../core/parts/partRegistry'
import { registerBundledPackages } from '../../parts/bundledExamples'
import { bool, num, tagRef } from '../../../core/types'
import type { EnumParamSpec, NumberListParamSpec, NumberParamSpec, ParamSpec, PartInstance, PartRefParamSpec } from '../../../core/types'
import {
  ownSpec,
  buildSceneTagIndex,
  coercePaste,
  normalizeNumber,
  sharedParam,
  sharedSpecs,
} from './paramLogic'

const ctx = (parts: PartInstance[] = [], targets: string[] = []) => ({ allParts: parts, targetIds: new Set(targets) })

const note = (id: string, params: Record<string, unknown>): PartInstance => {
  const p = createPart('annotation', id, [0, 0, 0])
  return { ...p, params: { ...p.params, ...params } } as PartInstance
}

describe('coercePaste', () => {
  it('clamps a number to the target range and step, as typing would', () => {
    const height = num('height', 'Height', 0.5, 0.1, 0.6, 0.01, 'm')
    expect(coercePaste(height, 3, ctx())).toBe(0.6)
    expect(coercePaste(height, -1, ctx())).toBe(0.1)
    const count = num('count', 'Count', 1, 0, 10, 1, '')
    expect(coercePaste(count, 2.6, ctx())).toBe(3)
    expect(coercePaste(count, 'x', ctx())).toBeNull()
  })

  it('takes a part reference only to another existing part', () => {
    const ref: PartRefParamSpec = { kind: 'partRef', key: 'r', label: 'R', default: '' }
    const parts = [note('a', {}), note('b', {})]
    expect(coercePaste(ref, 'b', ctx(parts, ['a']))).toBe('b')
    expect(coercePaste(ref, 'a', ctx(parts, ['a']))).toBeNull() // not itself
    expect(coercePaste(ref, 'gone', ctx(parts, ['a']))).toBeNull()
    expect(coercePaste(ref, '', ctx(parts, ['a']))).toBe('')
  })

  it('takes a table only at the target width, clamping every cell', () => {
    const grid: NumberListParamSpec = { kind: 'numberList', key: 'w', label: 'W', arity: 2, default: [], min: -1, max: 1 }
    expect(coercePaste(grid, [[0.5, 3]], ctx())).toEqual([[0.5, 1]])
    expect(coercePaste(grid, [[1, 2, 3]], ctx())).toBeNull()
    expect(coercePaste(grid, [[1, Number.NaN]], ctx())).toBeNull()
    expect(coercePaste(grid, 'rows', ctx())).toBeNull()
  })

  it('copies the table rather than sharing the clipboard array', () => {
    const grid: NumberListParamSpec = { kind: 'numberList', key: 'w', label: 'W', arity: 1, default: [] }
    const clip = [[1]]
    const out = coercePaste(grid, clip, ctx()) as number[][]
    expect(out).toEqual(clip)
    expect(out[0]).not.toBe(clip[0])
  })
})

describe('normalizeNumber', () => {
  it('keeps integer-step params on the grid and inside the range', () => {
    expect(normalizeNumber(num('n', 'N', 2, 1, 8, 2, ''), 5.2)).toBe(6)
    expect(normalizeNumber(num('n', 'N', 2, 1, 8, 2, ''), 11)).toBe(8)
    expect(normalizeNumber(num('s', 'S', 0, -3, 3, 0.1, ''), 1.234)).toBe(1.234)
  })
})

describe('sharedSpecs - a selection of different kinds edits only what means the same on all of them', () => {
  const kind = (...editable: ParamSpec[]) => ({ all: editable, editable })
  const keys = (specs: readonly ParamSpec[]) => specs.map((s) => s.key)

  it('matches twenty thousand ports without scanning the entire peer schema for each one', () => {
    const fields = Array.from({ length: 20000 }, (_, i): Extract<ParamSpec, { kind: 'tagRef' }> => ({
      kind: 'tagRef', key: 'lane' + i, label: 'Lane ' + i, dir: i < 10000 ? 'in' : 'out', stType: 'BOOL', default: '',
    }))
    let reads = 0
    const peer = fields.map(s => ({ ...s, get key() { reads++; return s.key } })).reverse()
    const shared = sharedSpecs([{ all: fields, editable: fields }, { all: peer, editable: peer }])
    expect(reads).toBeLessThan(10 * fields.length)
    expect(shared).toHaveLength(fields.length)
  })

  it('leaves out a key whose meaning differs: kind, unit, step, options', () => {
    const base = num('w', 'W', 1, 0, 2, 0.1, 'm')
    expect(sharedSpecs([kind(base), kind(bool('w', 'W', true))])).toEqual([])
    expect(sharedSpecs([kind(base), kind({ ...base, unit: 'in' })])).toEqual([])
    expect(sharedSpecs([kind(base), kind({ ...base, step: 0.5 })])).toEqual([])
    const en: EnumParamSpec = { kind: 'enum', key: 'm', label: 'M', default: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }
    expect(sharedSpecs([kind(en), kind({ ...en, options: [{ value: 'a', label: 'A' }] })])).toEqual([])
    expect(keys(sharedSpecs([kind(en), kind({ ...en, options: en.options.map((o) => ({ label: o.label, value: o.value })) })]))).toEqual(['m'])
  })

  it('narrows a number to the overlap of the ranges, and drops it when they do not overlap', () => {
    const a = num('h', 'H', 1, 0.2, 3, 0.1, 'm')
    const [h] = sharedSpecs([kind(a), kind({ ...a, min: 0.5, max: 5 })])
    expect(h).toMatchObject({ min: 0.5, max: 3 })
    expect(sharedSpecs([kind(a), kind({ ...a, min: 4, max: 5 })])).toEqual([])
  })

  it('leaves out a field one kind hides (visibleWhen, comms off), because only the editable list counts', () => {
    const s = num('s', 'S', 1, 0, 2, 0.1, '')
    expect(sharedSpecs([kind(s), { all: [s], editable: [] }])).toEqual([])
  })

  it('shares a field that reads another param only when that param means the same everywhere', () => {
    const speed = num('speed', 'Speed', 1, 0, 3, 0.1, 'm/s')
    const speedTag: ParamSpec = { ...tagRef('speedTag', 'Speed tag', 'in'), setpointFor: 'speed' }
    const a = { all: [speed, speedTag], editable: [speedTag] }
    expect(keys(sharedSpecs([a, { all: [speed, speedTag], editable: [speedTag] }]))).toEqual(['speedTag'])
    expect(sharedSpecs([a, { all: [{ ...speed, unit: 'FPM' }, speedTag], editable: [speedTag] }])).toEqual([])
    expect(sharedSpecs([a, { all: [speedTag], editable: [speedTag] }])).toEqual([])
  })
})

describe('per-part defaults across kinds - a belt and a roller start at different speeds', () => {
  beforeAll(() => {
    clearPackages()
    registerBundledPackages()
  })
  const make = (id: string, pkg: string, params: Record<string, unknown> = {}): PartInstance => {
    const p = createSdkPart(getPackage(pkg)!, id, [0, 0, 0]) as PartInstance
    return { ...p, params: { ...p.params, ...params } } as PartInstance
  }
  const speedOf = (p: PartInstance) => ownSpec(p, num('speed', '', 0, 0, 0, 0, '')) as NumberParamSpec

  it('a part with no stored value reads as its own default, not the first part\'s', () => {
    const belt = make('b', 'oip.belt-conveyor')
    const roller = make('r', 'oip.roller-conveyor')
    delete (roller.params as Record<string, unknown>).speed
    const { value, mixed } = sharedParam([belt, roller], 'speed')
    expect(mixed).toBe(true)
    expect(value).toBe(speedOf(belt).default)
    expect(sharedParam([roller], 'speed').value).toBe(speedOf(roller).default)
  })
})

describe('buildSceneTagIndex', () => {
  const bank: PartPackage = {
    format: PACKAGE_FORMAT, id: 'test.bank', name: 'Bank',
    geometry: { kind: 'drawn', bounds: { length: 2, width: 1, top: 1 } },
    behavior: 'definePart({ step() {} })',
    params: {
      lamps: { type: 'tag', dir: 'out', stType: 'BOOL', length: 10000, default: 'Lamp' },
      row: { type: 'tag', dir: 'in', stType: 'BOOL', length: 3, default: '' },
      single: { type: 'tag', dir: 'out', stType: 'INT', default: 'Lamp[9999]' },
      bare: { type: 'tag', dir: 'out', stType: 'INT', default: '' },
    },
  }

  it('marks an overlapping cell and its array without listing unwired cells', () => {
    withProbePackage(bank, pkg => {
      const part = createSdkPart(pkg, 'bank', [0, 0, 0])
      part.params = {}
      const index = buildSceneTagIndex([part])
      expect(index.suggestions).toEqual(['Lamp', 'Lamp[9999]'])
      for (const tag of index.suggestions) {
        expect(index.signals.get(tag)).toMatchObject({ writers: 2, uses: 2, types: new Set(['BOOL', 'INT']) })
      }
      expect(index.binding('Lamp', 10000)?.writers).toBe(2)
    })
  })

  it('counts only the cells in each array prefix, keeping scalar and controller names distinct', () => {
    withProbePackage(bank, pkg => {
      const part = createSdkPart(pkg, 'bank', [0, 0, 0])
      part.params.row = 'Lamp'
      part.params.bare = 'Lamp'
      const index = buildSceneTagIndex([
        part, ...[' Lamp[2] ', 'Lamp[3]', 'Lamp[01]', 'Lamp[10000]', 'Peer::Lamp[2]'].map((tag, i) => note(String(i), { tag })),
      ])
      expect(index.binding('Lamp')).toMatchObject({ readers: 0, writers: 1, types: new Set(['INT']) })
      expect(index.binding('Lamp', 3)).toMatchObject({ readers: 2, writers: 1, types: new Set(['BOOL']) })
      expect(index.binding('Lamp', 10000)).toMatchObject({ readers: 3, writers: 2 })
      expect(index.binding('Lamp[2]')).toMatchObject({ readers: 2, writers: 1 })
      expect(index.binding('Lamp[3]')).toMatchObject({ readers: 1, writers: 1 })
      expect(index.binding('Lamp[9999]')).toMatchObject({ readers: 0, writers: 2 })
      for (const tag of ['Lamp[01]', 'Lamp[10000]', 'Peer::Lamp[2]']) {
        expect(index.binding(tag)).toMatchObject({ readers: 1, writers: 0 })
      }
    })
  })

  it('does not count a writer whose communications are turned off', () => {
    withProbePackage({ ...bank, commsParam: 'enabled' }, pkg => {
      const part = createSdkPart(pkg, 'off', [0, 0, 0])
      part.params.enabled = false
      const index = buildSceneTagIndex([part, note('read', { tag: 'Lamp[2]' })])
      expect(index.suggestions).toEqual(['Lamp[2]'])
      expect(index.written.size).toBe(0)
    })
  })
})
