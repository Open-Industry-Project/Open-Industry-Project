import { expect, it } from 'vitest'
import { breakpointTags, checkedPredicate } from './breakpointTags'
import { breakpointExpression } from '../breakpointExpression'
import type { ProgramSurface } from '../../plc/programSurface'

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
  expect(tags.index.names).toEqual(['CaseMuteA1', 'CaseFeed', 'Main.Count'])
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
