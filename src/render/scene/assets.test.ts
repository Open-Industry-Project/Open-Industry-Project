// @unlocked-realm
import { afterEach, expect, it, vi } from 'vitest'
import { Assets } from './assets'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([true, false])('releases an idle native decoder while keeping model data (native %s)', async native => {
  vi.useFakeTimers()
  class Decoder {
    static active: Decoder[] = []
    onmessage!: (event: { data: { id: number; model: object } }) => void
    onerror!: (event: { message: string }) => void
    terminate = vi.fn()
    constructor() { Decoder.active.push(this) }
    postMessage({ id }: { id: number }) {
      setTimeout(() => this.onmessage({ data: { id, model: { id } } }), 1000)
    }
  }
  vi.stubGlobal('Worker', Decoder)
  const assets = new Assets(native)
  const url = 'data:model/gltf-binary;base64,AA=='
  const first = assets.model(url)
  await vi.advanceTimersByTimeAsync(800)
  const worker = Decoder.active[0]!
  expect(worker.terminate).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(900)
  expect(await first).toEqual({ id: 1 })
  expect(worker.terminate).toHaveBeenCalledTimes(native ? 1 : 0)
  expect(assets.model(url)).toBe(first)
  const second = assets.model('data:model/gltf-binary;base64,AQ==')
  await vi.advanceTimersByTimeAsync(5)
  expect(Decoder.active.length).toBe(native ? 2 : 1)
  if (native) worker.onerror({ message: 'late worker error' })
  await vi.advanceTimersByTimeAsync(1000)
  expect(await second).toEqual({ id: 2 })
  assets.dispose()
  await vi.advanceTimersByTimeAsync(1000)
  expect(Decoder.active.at(-1)!.terminate).toHaveBeenCalledOnce()
})
