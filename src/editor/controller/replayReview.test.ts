import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BoxFrame } from '../../core/frame'
import { RecordingEncoder } from '../../core/live/recording'
import type { SimClient } from '../../sim/client'
import type { BranchResult } from '../../sim/replayBranch'
import { ReplaySession } from '../../sim/replaySession'
import type { ReplaySample } from '../../sim/stateAt'
import { RunRecording } from './recording'

function frame(simTime: number): BoxFrame {
  return {
    simTime, count: 0, ids: new Uint32Array(), positions: new Float32Array(), quats: new Float32Array(),
    halfExtents: new Float32Array(), colors: new Float32Array(), kinds: new Uint8Array(), partIds: [],
  }
}

function exact(time: number): ReplaySample {
  return { hz: 60, endTime: 3, states: [{ step: time * 60, time, verified: true }], frame: frame(time) }
}

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const show = vi.fn<(frame: BoxFrame) => void>()
  const host = {
    lastFrame: frame(3), view: { applyBoxFrame: show },
    store: { getState: () => ({ running: true, paused: true }) },
  }
  // EditorController constructs the recording before it assigns its simulation client.
  const r = new RunRecording(host as unknown as ConstructorParameters<typeof RunRecording>[0], vi.fn())
  const sim = { runEpoch: 1, replayCut: null as SimClient['replayCut'] }
  Object.assign(host, { sim })
  const encoder = new RecordingEncoder()
  for (const time of [1, 2, 3]) {
    const packet = encoder.encode(frame(time), { Count: time }, time === 2, r.history.budget)
    expect(r.history.accept(packet)).toBe(true)
  }
  const seek = vi.spyOn(ReplaySession.prototype, 'seek').mockImplementation(async time => exact(time))
  const branch = vi.spyOn(ReplaySession.prototype, 'branch')
  return { r, show, seek, branch, sim, live: host.lastFrame }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('shows the reason for input replay only at the current verified step', async () => {
  const { r, seek } = setup()
  const fallback = { reason: 'script' as const, partId: 'p' }
  seek.mockResolvedValueOnce({ ...exact(1), fallback })
  r.seek(1)
  await vi.advanceTimersByTimeAsync(150)
  expect(r.review.fallback).toEqual(fallback)
  r.seek(2)
  expect(r.review.fallback).toBeUndefined()
  await vi.advanceTimersByTimeAsync(150)
  expect(r.review.verified).toBe(true)
  expect(r.review.fallback).toBeUndefined()
})

it('ignores a reconstruction that finishes after returning to live', async () => {
  const { r, show, seek, live } = setup()
  const later = pending<ReplaySample>()
  seek.mockReturnValueOnce(later.promise)
  r.seek(1)
  vi.runOnlyPendingTimers()
  expect(seek).toHaveBeenCalledOnce()
  r.leave()
  later.resolve(exact(1))
  await later.promise
  expect(r.preview).toBeNull()
  expect(r.review.verified).toBe(false)
  expect(show.mock.lastCall?.[0]).toBe(live)
})

it('ignores a branch step that finishes after returning to live', async () => {
  const { r, show, branch, live } = setup()
  r.seek(1)
  await vi.runOnlyPendingTimersAsync()
  const later = pending<BranchResult>()
  branch.mockResolvedValueOnce({ step: 60, frame: frame(1), watch: {} }).mockReturnValueOnce(later.promise)
  r.review.fork()
  await Promise.resolve()
  r.review.step()
  expect(branch).toHaveBeenLastCalledWith({ advance: 1 })
  r.leave()
  later.resolve({ step: 61, frame: frame(61 / 60), watch: {} })
  await later.promise
  expect(r.review.branch).toBeUndefined()
  expect(r.review.busy).toBe(false)
  expect(show.mock.lastCall?.[0]).toBe(live)
})

it('holds the visual gap past the input cutoff, with verification still available at the cutoff', async () => {
  const { r, sim, seek, branch } = setup()
  sim.replayCut = { reason: 'disabled', t: 1 }
  r.seek(1.5)
  await vi.runOnlyPendingTimersAsync()
  expect(r.preview?.gap).toBe(true)
  expect(r.review.unavailable).toBe(true)
  expect(seek).not.toHaveBeenCalled()
  r.review.fork()
  expect(branch).not.toHaveBeenCalled()
  r.seek(1)
  await vi.runOnlyPendingTimersAsync()
  expect(r.review.verified).toBe(true)
  expect(r.review.unavailable).toBe(false)
})

it('keeps a temporary still on screen while the worker fills a visual gap, then restores the verified frame', async () => {
  const { r, show, seek } = setup()
  const later = pending<ReplaySample>()
  seek.mockReturnValueOnce(later.promise)
  r.seek(1.5)
  vi.runOnlyPendingTimers()
  expect(r.preview?.gap).toBe(true)
  const verified = exact(1.5)
  await r.capture(3, async () => {
    const still = show.mock.lastCall?.[0]
    expect(still?.simTime).toBe(3)
    later.resolve(verified)
    await later.promise
    expect(show.mock.lastCall?.[0]).toBe(still)
  })
  expect(r.preview?.gap).toBe(false)
  expect(r.cursor).toBe(1.5)
  expect(show.mock.lastCall?.[0]).toBe(verified.frame)
})
