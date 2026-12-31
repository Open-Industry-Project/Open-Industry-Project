import { describe, expect, it } from 'vitest'
import { updateMessage, type UpdateState } from './desktopUpdate'

const state = (phase: UpdateState['phase'], managed = false): UpdateState => ({ version: '2026.12.10', phase, latest: '2026.12.11', error: null, managed, replaces: !managed, automatic: true })

describe('updateMessage', () => {
  it('speaks unasked only when there is something to do', () => {
    const said = (['idle', 'checking', 'current', 'available', 'loading', 'ready', 'failed'] as const)
      .filter((phase) => updateMessage({ state: state(phase), asked: false }))
    expect(said).toEqual(['available', 'ready'])
    expect(updateMessage({ state: null, asked: false })).toBeNull()
  })

  it('answers a check that someone asked for', () => {
    expect(updateMessage({ state: null, asked: true })).toBe('notInstalled')
    expect(updateMessage({ state: state('current'), asked: true })).toBe('current')
    expect(updateMessage({ state: state('failed'), asked: true })).toBe('failed')
  })

  it('sends a person with a managed copy to the administrator', () => {
    expect(updateMessage({ state: state('available', true), asked: true })).toBe('managed')
    expect(updateMessage({ state: state('available', true), asked: false })).toBeNull()
  })
})
