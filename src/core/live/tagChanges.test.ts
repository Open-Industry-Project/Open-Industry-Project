import { describe, expect, it } from 'vitest'
import { MAX_TAG_CHANGES, TagChangeHistory, type TagChange } from './tagChanges'

const run = (): TagChangeHistory => {
  const h = new TagChangeHistory()
  h.accept([
    { t: 0, tag: 'Run', value: false },
    { t: 0, tag: 'Eye', value: false, part: 'eye1' },
  ])
  // a pulse one step long: the frames, sampled at 20 Hz, would miss it
  h.accept([{ t: 1.001, tag: 'Eye', value: true, part: 'eye1' }, { t: 1.002, tag: 'Eye', value: false, part: 'eye1' }])
  h.accept([{ t: 2, tag: 'Run', value: true }])
  return h
}

describe('the exact tag history', () => {
  it('answers a value at any time and keeps a pulse one step long', () => {
    const h = run()
    expect(h.valueAt('Run', 1.5)?.value).toBe(false)
    expect(h.valueAt('Run', 2)?.value).toBe(true)
    expect(h.valueAt('Eye', 1.0015)?.value).toBe(true)
    expect(h.changesOf('Eye', 1, 3).map((c) => [c.t, c.value])).toEqual([[1.001, true], [1.002, false]])
    expect(h.valueAt('Missing', 5)).toBeUndefined()
    expect(h.has('Eye')).toBe(true)
  })

  it("keeps a part's own writes apart, and hands every part the controller's values", () => {
    const h = run()
    h.accept([{ t: 3, tag: 'Eye', value: true, part: 'eye2' }])
    expect(h.valueAt('Eye', 3, 'eye1')?.value).toBe(false)
    expect(h.valueAt('Eye', 3, 'eye2')?.value).toBe(true)
    expect(h.valueAt('Run', 3, 'belt')?.value).toBe(true)
    expect(h.partTagsAt('eye1', 1.0015)).toEqual({ Eye: true })
  })

  it('still knows every value after dropping the changes before a time', () => {
    const h = run()
    h.trimBefore(1.5)
    expect(h.exactFrom).toBe(1.5)
    expect(h.count).toBe(1)
    expect(h.valueAt('Eye', 1.6, 'eye1')?.value).toBe(false)
    expect(h.valueAt('Run', 1.6)?.value).toBe(false)
    expect(h.clip(1.5, 3)).toEqual({
      start: expect.arrayContaining([expect.objectContaining({ tag: 'Run', value: false }), expect.objectContaining({ tag: 'Eye', value: false })]),
      changes: [{ t: 2, tag: 'Run', value: true }],
    })
  })

  it('while recording is off keeps only the latest values, and is exact again from when it resumes', () => {
    const h = run()
    h.record(false, 2.5)
    h.accept([{ t: 3, tag: 'Run', value: false }, { t: 3.5, tag: 'Run', value: true }])
    expect(h.count).toBe(5)
    h.record(true, 4)
    expect(h.exactFrom).toBe(4)
    expect(h.valueAt('Run', 4)?.value).toBe(true)
  })

  it('drops the oldest changes past its cap, keeping their values', () => {
    const h = new TagChangeHistory()
    const many: TagChange[] = Array.from({ length: MAX_TAG_CHANGES + 10 }, (_, i) => ({ t: i, tag: 'Count', value: i }))
    h.accept([{ t: -1, tag: 'Other', value: 'kept' }, ...many])
    expect(h.count).toBeLessThanOrEqual(MAX_TAG_CHANGES)
    expect(h.exactFrom).toBeGreaterThan(0)
    expect(h.valueAt('Other', MAX_TAG_CHANGES)?.value).toBe('kept')
    expect(h.valueAt('Count', MAX_TAG_CHANGES + 9)?.value).toBe(MAX_TAG_CHANGES + 9)
  })

  it('preserves strings and writer order when a trim folds simultaneous changes', () => {
    const h = new TagChangeHistory()
    h.accept([
      { t: 0, tag: 'Mode', value: 'waiting', part: 'a' },
      { t: 0, tag: 'Mode', value: false },
      { t: 0, tag: 'Mode', value: '送信中', part: 'a' },
      { t: 1, tag: 'Speed', value: -0.75, part: 'a' },
      { t: 1, tag: 'Mode', value: '', part: 'b' },
    ])
    h.trimBefore(1)
    expect(h.valueAt('Mode', 1, 'unknown')?.value).toBe(false)
    expect(h.valueAt('Mode', 1, 'a')?.value).toBe('送信中')
    expect(h.partTagsAt('a', 1)).toEqual({ Mode: '送信中', Speed: -0.75 })
    expect(h.changesOf('Mode', 1, 1)).toEqual([{ t: 1, tag: 'Mode', value: '', part: 'b' }])
    expect(h.clip(1, 2).changes).toEqual([])
    expect(h.clip(1, 2).start).toHaveLength(4)
  })

  it('keeps the last unrecorded change through a trim, independent of other runs', () => {
    const h = run(), other = run()
    h.record(false, 2.5)
    h.accept([{ t: 3, tag: 'Run', value: false }])
    h.record(true, 4)
    expect(h.valueAt('Run', 4)?.value).toBe(false)
    h.trimBefore(4)
    expect(h.valueAt('Run', 4)?.value).toBe(false)
    expect(h.clip(4, 4).start).toContainEqual({ t: 3, tag: 'Run', value: false })
    h.clear()
    expect(h.exactFrom).toBe(0)
    expect(h.has('Run')).toBe(false)
    expect(other.valueAt('Run', 4)?.value).toBe(true)
  })
})
