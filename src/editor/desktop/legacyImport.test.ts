import { describe, expect, it } from 'vitest'
import { mergeShared, newerTexts, settingsToKeep } from './legacyImport'

describe('what the earlier desktop app kept', () => {
  it('takes preferences this app has no value for, and never project state', () => {
    const old = {
      'oip-web/keymap': 'a', 'oip-web/appearance': 'dark', 'oip-web/document-id': 'doc-1', 'oip-web/project': '{}',
      'oip-web/project-stamp/doc-1': 'x', 'oip-web/project-journal/doc-1': '{}', 'oip-web/project-tutorial-run': 't',
      'oip-web/shared-projects': '[]', other: 'no',
    }
    expect(settingsToKeep(old, (key) => key === 'oip-web/appearance')).toEqual([['oip-web/keymap', 'a'], ['oip-web/project-tutorial-run', 't']])
  })

  it('keeps every shared project, so no room loses its owner token', () => {
    const mine = JSON.stringify([{ room: 'a', ownerToken: 'mine' }])
    const old = JSON.stringify([{ room: 'a', ownerToken: 'old' }, { room: 'b', ownerToken: 'b' }])
    expect(JSON.parse(mergeShared(old, mine)!)).toEqual([{ room: 'a', ownerToken: 'mine' }, { room: 'b', ownerToken: 'b' }])
    expect(mergeShared(mine, mine)).toBeNull()
  })

  it('prefers a pending write over the row, unless the row was written after its saves were refused', () => {
    const old = { 'oip-web/document-id': 'doc-1', 'oip-web/project': 'local', 'oip-web/project-journal/doc-2': 'journal' }
    expect([...newerTexts(old, () => 5)]).toEqual([['doc-1', 'local'], ['doc-2', 'journal']])
    const behind = { ...old, 'oip-web/project-behind': JSON.stringify({ doc: 'doc-1', since: 4 }) }
    expect([...newerTexts(behind, () => 5)]).toEqual([['doc-2', 'journal']])
    expect([...newerTexts(behind, () => 3)].length).toBe(2)
    expect([...newerTexts({ 'oip-web/project': 'local' }, () => undefined)]).toEqual([[null, 'local']])
  })
})
