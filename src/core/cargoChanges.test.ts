import { expect, it } from 'vitest'
import { PendingRows } from './cargoChanges'

it('borrows published rows but isolates native storage and merges skipped snapshots', () => {
  const pending = new PendingRows()
  pending.take(100)
  const published = Uint32Array.of(1, 32, 60)
  pending.addPublished(published)
  expect(pending.take(100)).toBe(published)
  const rows = Uint32Array.of(3, 32, 99)
  const snapshot = { rows, revision: 1, full: false, length: 2 }
  pending.addSnapshot(snapshot)
  rows[0] = 7
  const kept = pending.take(100)
  expect(kept).toEqual(Uint32Array.of(3, 32))
  pending.addSnapshot(snapshot)
  rows[0] = 9
  pending.addPublished(published)
  expect(pending.take(100)).toEqual(Uint32Array.of(1, 7, 32, 60))
  expect(kept).toEqual(Uint32Array.of(3, 32))
  pending.addPublished(published)
  pending.addPublished(undefined)
  expect(pending.take(100)).toBeUndefined()
  pending.addPublished(published)
  expect(pending.take(99)).toBeUndefined()
})
