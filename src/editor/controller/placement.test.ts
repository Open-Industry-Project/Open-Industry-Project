import { expect, it, vi } from 'vitest'
import { SCENE_VERSION, type SdkPart } from '../../core/types'
import { startNotePlacement } from '../sceneNotes'
import { EditorStore } from '../store/store'
import { beginPlacingSession, endPlacingSession, placePart, PlacementState, previewPlacing, type PlacementDeps } from './placement'

it.each([false, true])('pins one live value without parenting it to run-owned cargo (transient = %s)', (transient) => {
  const host: SdkPart = { id: 'host', type: 'part', packageId: 'test.host', position: [0, 0, 0], rotationY: 0, params: {} }
  const store = new EditorStore({ version: SCENE_VERSION, parts: [host] })
  if (transient) store.setLiveCargoHost({ pose: () => null, runScoped: () => {}, runScopedIds: () => new Set([host.id]) })
  store.setRunning(true)
  store.setShowNotes(false)
  const ec = {
    store,
    view: { setStaging: vi.fn(), surfaceAt: () => ({ partId: host.id }) },
    resetSnap: vi.fn(), applyLiveSnap: () => null, restUnderCursor: () => [1, 0.8, 2],
  } as unknown as PlacementDeps
  const pl = new PlacementState()
  const tag = 'Cell::Line.Rate'
  startNotePlacement(store, tag)
  beginPlacingSession(pl, ec, 'annotation')
  previewPlacing(pl, ec, 20, 30, false)
  expect(pl.preview?.part).toMatchObject({ type: 'annotation', params: { tag, text: tag }, position: [1, 2, 2] })
  expect(store.canUndo).toBe(false)
  placePart(pl, ec, 'annotation', pl.preview!)
  const placed = store.documentScene().parts.at(-1)!
  expect(placed).toMatchObject({ type: 'annotation', params: { tag } })
  expect(placed.parent).toBe(transient ? undefined : host.id)
  expect(store.getState()).toMatchObject({ selectedIds: [placed.id], mode: 'idle', showNotes: true, placingNoteTag: null })
  store.undo()
  expect(store.getState().scene.parts.some(p => p.type === 'annotation')).toBe(false)
  expect(store.canUndo).toBe(false)
})

it('refuses to pin over another placement or into a read-only scene', () => {
  const store = new EditorStore({ version: SCENE_VERSION, parts: [] })
  store.startPlacing('building')
  startNotePlacement(store, 'Rate')
  expect(store.getState().placingType).toBe('building')
  store.cancelPlacing()
  store.setReadOnly(true)
  store.setShowNotes(false)
  startNotePlacement(store, 'Rate')
  expect(store.getState()).toMatchObject({ mode: 'idle', showNotes: false })
})

it('stages only the newest pointer and ignores answers after the placement session closes', async () => {
  const state = { mode: 'placing', placingType: 'annotation', scene: { parts: [] } }
  const pending: ((ready: boolean) => void)[] = []
  const prepareSurface = vi.fn(() => new Promise<boolean>(resolve => pending.push(resolve)))
  const surfaceAt = vi.fn(() => null)
  const setTransient = vi.fn()
  const ec = {
    store: { getState: () => state, setTransient },
    view: { setStaging: vi.fn(), prepareSurface, surfaceAt },
    resetSnap: vi.fn(), applyLiveSnap: () => null, restUnderCursor: () => [1, 0, 1],
  } as unknown as PlacementDeps
  const pl = new PlacementState()
  beginPlacingSession(pl, ec, 'annotation')
  for (const x of [1, 2, 3]) previewPlacing(pl, ec, x, 4, false)
  expect(prepareSurface).toHaveBeenCalledTimes(1)
  pending.shift()!(true)
  await Promise.resolve()
  expect(prepareSurface.mock.calls).toEqual([[1, 4], [3, 4]])
  expect(surfaceAt).not.toHaveBeenCalled()
  pending.shift()!(true)
  await Promise.resolve()
  expect(pl.preview?.clientX).toBe(3)
  expect(setTransient).toHaveBeenCalledTimes(1)
  previewPlacing(pl, ec, 5, 4, false)
  expect(pl.preview).toBeNull()
  endPlacingSession(pl, ec)
  beginPlacingSession(pl, ec, 'annotation')
  pending.shift()!(true)
  await Promise.resolve()
  expect(setTransient).toHaveBeenCalledTimes(1)
  expect(pl.preview).toBeNull()
})

it('can preview another placement after a failed surface read', async () => {
  const state = { mode: 'placing', placingType: 'annotation', scene: { parts: [] } }
  const failure = Error('lost device')
  const prepareSurface = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(true)
  const setTransient = vi.fn()
  const ec = {
    store: { getState: () => state, setTransient },
    view: { setStaging: vi.fn(), prepareSurface, surfaceAt: () => null },
    resetSnap: vi.fn(), applyLiveSnap: () => null, restUnderCursor: () => [1, 0, 1],
  } as unknown as PlacementDeps
  const pl = new PlacementState()
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    beginPlacingSession(pl, ec, 'annotation')
    previewPlacing(pl, ec, 1, 4, false)
    previewPlacing(pl, ec, 2, 4, false)
    await Promise.resolve()
    await Promise.resolve()
    expect(report).toHaveBeenCalledWith(expect.any(String), failure)
    expect(setTransient).not.toHaveBeenCalled()
    previewPlacing(pl, ec, 3, 4, false)
    await Promise.resolve()
    expect(prepareSurface.mock.calls).toEqual([[1, 4], [3, 4]])
    expect(pl.preview?.clientX).toBe(3)
  } finally {
    report.mockRestore()
  }
})
