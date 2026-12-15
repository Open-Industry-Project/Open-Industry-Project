import { describe, expect, it } from 'vitest'
import { JOLT_THREADS_MIN_CORES, joltThreadsMode, joltThreadsToken, joltThreadsWanted, joltWorkerLimit } from './joltThreads'

const modeFor = (query: string): string => joltThreadsMode(`jolt${joltThreadsToken(new URLSearchParams(query))}-noplcthread`)

it('lets benchmarks reduce the worker pool within the machine and build limits', () => {
  expect(joltWorkerLimit(1)).toBe(1)
  expect(joltWorkerLimit(8)).toBe(6)
  expect(joltWorkerLimit(16)).toBe(8)
  expect(joltWorkerLimit(16, 4)).toBe(4)
  for (const n of [NaN, 0, -1, 1.5, 7]) expect(() => joltWorkerLimit(8, n)).toThrow()
  expect(() => joltWorkerLimit(32, 9)).toThrow()
})

describe('which Jolt build the sim worker loads', () => {
  it('threads by default on a machine with enough cores', () => {
    expect(joltThreadsWanted('auto', JOLT_THREADS_MIN_CORES, true)).toBe(true)
    expect(joltThreadsWanted('auto', 16, true)).toBe(true)
  })

  it('stays single-threaded below the core count, and when the browser gives none', () => {
    expect(joltThreadsWanted('auto', JOLT_THREADS_MIN_CORES - 1, true)).toBe(false)
    expect(joltThreadsWanted('auto', 4, true)).toBe(false)
    expect(joltThreadsWanted('auto', 0, true)).toBe(false)
  })

  it('never threads without cross-origin isolation, whatever was asked', () => {
    expect(joltThreadsWanted('auto', 16, false)).toBe(false)
    expect(joltThreadsWanted('on', 16, false)).toBe(false)
  })

  it('the query overrides the core count both ways', () => {
    expect(joltThreadsWanted('on', 2, true)).toBe(true)
    expect(joltThreadsWanted('off', 16, true)).toBe(false)
  })

  it('reads the page query through the worker name', () => {
    expect(modeFor('')).toBe('auto')
    expect(modeFor('scene=demo')).toBe('auto')
    expect(modeFor('joltthreads')).toBe('on')
    expect(modeFor('joltthreads=1')).toBe('on')
    expect(modeFor('joltthreads=0')).toBe('off')
    // the controller's own tokens hold the word "thread" and must not be read as this one
    expect(joltThreadsMode('jolt-plcthread')).toBe('auto')
    expect(joltThreadsMode('jolt-noplcthread')).toBe('auto')
    expect(joltThreadsToken(null)).toBe('')
  })
})
