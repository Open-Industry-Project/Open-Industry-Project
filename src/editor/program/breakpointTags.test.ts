import { expect, it } from 'vitest'
import { breakpointTags, checkedPredicate } from './breakpointTags'
import { breakpointExpression } from '../breakpointExpression'
import { surfaceOf, type ProgramSurface } from '../../plc/programSurface'
import { compile } from '../../plc/compile'
import { Aliases, LocalPlcLink } from '../../plc/link/plcLink'
import { memoryTable } from '../../core/watchTable'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'
import { registerPackage, unregisterPackage } from '../../core/parts/partRegistry'
import type { PartInstance } from '../../core/types'
import { breakpointOwners, hitParts, wired } from './breakpointParts'

const surface: ProgramSurface = {
  inputs: ['CaseMuteA1'], outputs: ['CaseFeed'], bindable: ['Main.Count'],
  aliases: [['Count', 'Main.Count']], wide: {},
  vars: {
    CaseMuteA1: { type: 'BOOL', constant: false },
    CaseFeed: { type: 'BOOL', constant: false },
    'Main.Count': { type: 'INT', constant: false },
  },
}
const tags = breakpointTags(surface)
it('resolves aliases and case before saving worker keys', () => {
  expect(tags.resolve('count')).toBe('Main.Count')
  expect(tags.resolve('Count.15')).toBe('Main.Count.15')
  expect(tags.resolve('Count.16')).toBeUndefined()
  expect(tags.error('CaseFeed', true)).toBeUndefined()
  expect(tags.error('Count', true)).toContain('BOOL')
  expect(tags.error('missing')).toContain('missing')
  const input = breakpointExpression('casefeed AND Count > 0')!
  expect(checkedPredicate(input, tags).predicate).toMatchObject({
    left: { key: 'CaseFeed' }, right: { left: { key: 'Main.Count' } },
  })
})

it('refuses incompatible comparisons, unknown keys and non-Boolean expressions', () => {
  for (const source of ['Count', 'Count = TRUE', 'Count AND CaseFeed', 'CaseFeed > FALSE', 'NOT missing']) {
    const result = checkedPredicate(breakpointExpression(source)!, tags)
    expect(result.error, source).toBeTruthy()
    expect(result.predicate).toBeUndefined()
  }
})

it('uses live types for keys provided only at runtime', () => {
  const live = breakpointTags(null, { 'Cell.X': false, 'Cell.Y': 12 })
  expect(live.error('Cell.X', true)).toBeUndefined()
  expect(live.error('Cell.Y', true)).toContain('BOOL')
})

function banks() {
  const program = compile([
    'TYPE Cell : STRUCT Ready: BOOL; Code: DINT; END_STRUCT; END_TYPE',
    'PROGRAM Main',
    'VAR_OUTPUT Eye: ARRAY[0..65536] OF BOOL; Run: BOOL; END_VAR',
    'VAR_INPUT Cells: ARRAY[-1..9999] OF Cell; END_VAR',
    'VAR Counts: ARRAY[0..9999] OF DINT; END_VAR',
    'Eye[65536] := Cells[-1].Ready; END_PROGRAM',
    'CONFIGURATION C TASK T(INTERVAL := T#10ms,PRIORITY := 1);',
    'PROGRAM A WITH T : Main; END_CONFIGURATION',
  ].join('\n'))
  const link = new LocalPlcLink(program)
  const plan = link.watchPlan()!
  const aliases = link.aliases
  if (!(aliases instanceof Aliases)) throw new Error('Expected a single instance')
  const surface = surfaceOf(program)
  const image = memoryTable(plan.layout, plan.memory)
  return { surface, aliases, cold: breakpointTags(surface), live: breakpointTags(surface, image, aliases) }
}

it('resolves compact array indices before and during Play', () => {
  const { cold, live, aliases } = banks()
  for (const tags of [cold, live]) {
    expect(tags.index.names.length).toBeLessThan(10)
    expect(tags.resolve('a.eye[9999]')).toBe('A.Eye[9999]')
    expect(tags.error('Eye[65536]', true)).toBeUndefined()
    expect(tags.error('cells[9999].Code', true)).toContain('BOOL')
    expect(tags.resolve('cells[9999].code.31')).toBe('A.Cells[9999].Code.31')
    expect(tags.error('Cells[-1].Code.32')).toContain('Cells[-1].Code.32')
    expect(tags.error('Cells[-2].Code')).toContain('-1')
    for (const invalid of ['Eye', 'Eye[65537]', 'Eye[01]', 'Eye[-0]', 'Eye[+2]', 'Eye[0.5]', 'Eye[]']) {
      expect(tags.error(invalid), invalid).toContain('65536')
    }
    const input = breakpointExpression('cells[-1].ready AND Counts[9999] > 2')!
    expect(checkedPredicate(input, tags).predicate).toMatchObject({
      left: { key: 'A.Cells[-1].Ready' }, right: { left: { key: 'A.Counts[9999]' } },
    })
    expect(breakpointExpression('Eye[-Counts[0]]')).toBeUndefined()
  }
  expect(aliases.built).toBe(false)
})

it('connects breakpoint suggestions and hits to enabled parts by cell, bank, alias or word', ({ onTestFinished }) => {
  const { surface, aliases, cold, live } = banks()
  const packageId = 'test.breakpoint-banks'
  registerPackage({
    id: packageId, format: PACKAGE_FORMAT, name: 'Bank', commsParam: 'enabled',
    params: {
      enabled: { type: 'boolean', default: true },
      bank: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Eye', length: 10000 },
      one: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
      code: { type: 'tag', dir: 'out', stType: 'DINT', default: '' },
    },
    behavior: 'definePart({ step() {} })',
    geometry: { kind: 'rig', links: [], joints: [], bounds: { length: 1, width: 1, top: 1 } },
  })
  onTestFinished(() => { unregisterPackage(packageId) })
  const part = (id: string, params: Record<string, string | boolean>): PartInstance => ({
    id, packageId, type: 'part', position: [0, 0, 0], rotationY: 0, params: { enabled: true, ...params },
  })
  const parts = [
    part('bank', {}), part('single', { bank: '', one: 'a.Eye[9999]', code: 'Cells[-1].Code' }),
    part('off', { enabled: false }), part('scalar', { bank: '', one: 'Run' }),
  ]
  const stopped = breakpointOwners(parts, cold.binding)
  const playing = breakpointOwners(parts, live.binding)
  function check(key: string, ids: string[]) {
    expect(wired(parts, [key], undefined, surface), key).toEqual(ids)
    const rule = { id: key, hold: 0, test: { type: 'change' as const, key } }
    expect(hitParts({ kind: 'condition', t: 1, rule }, parts, aliases), key).toEqual(ids)
    expect(stopped(key), key).toBe(ids.join(', '))
    expect(playing(key), key).toBe(ids.join(', '))
  }
  check('A.Eye[9999]', ['bank', 'single'])
  check('A.Eye[10000]', [])
  check('A.Cells[-1].Code.31', ['single'])
  check('A.Run', ['scalar'])
  expect(aliases.built).toBe(false)
})
