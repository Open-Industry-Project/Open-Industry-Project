import { afterEach, describe, expect, it, vi } from 'vitest'
import { nativeFiles } from './nativeFiles'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('native project folders', () => {
  it('sends typed assets only on folder reads and writes and retains failed paths', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce(Response.json({ root: 'A', files: [
        { path: 'program.st', contents: 'Run' }, { path: 'asset', contents: { base64: 'AP+AAQ==' } },
      ], docId: null }))
      .mockResolvedValueOnce(Response.json({ moved: ['program.st'], failed: ['asset'], error: 'Asset unavailable' }))
      .mockResolvedValueOnce(Response.json({ error: 'Access denied' }))
    vi.stubGlobal('fetch', rpc)
    const { api } = nativeFiles('token')
    const read = await api.readAt('A')
    expect(read?.files[1]?.contents).toEqual(new Uint8Array([0, 255, 128, 1]))
    const ops = read!.files.map(file => ({ ...file, expect: null }))
    expect(await api.write('A', ops)).toEqual({ moved: ['program.st'], failed: ['asset'], error: 'Asset unavailable' })
    expect(rpc.mock.calls[1]?.[0]).toBe('/__native/token/files')
    expect(JSON.parse(rpc.mock.calls[1]?.[1].body)).toEqual({ action: 'write', root: 'A', ops: [
      { path: 'program.st', contents: 'Run', expect: null },
      { path: 'asset', contents: { base64: 'AP+AAQ==' }, expect: null },
    ] })
    expect(await api.write('B', ops)).toEqual({ moved: [], failed: ['program.st', 'asset'], error: 'Access denied' })
  })

  it('drains queued registry changes in order and rejects a failed save', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(Response.json({ error: 'Registry unavailable' }))
    vi.stubGlobal('fetch', rpc)
    const { api, flush } = nativeFiles('token')
    void api.remember('doc', { signature: 'new' })
    void api.remember('doc', { unwritten: true })
    await expect(flush()).rejects.toThrow('Registry unavailable')
    expect(rpc.mock.calls.map(call => JSON.parse(call[1].body).patch)).toEqual([{ signature: 'new' }, { unwritten: true }])
  })

  it('releases the live watch without callbacks after leaving the folder', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const rpc = vi.fn()
      .mockResolvedValueOnce(Response.json(false))
      .mockResolvedValueOnce(Response.json(true))
      .mockResolvedValueOnce(Response.json(null))
    vi.stubGlobal('fetch', rpc)
    const { api } = nativeFiles('token')
    const onChange = vi.fn()
    const off = api.watchScripts!('A', onChange)
    await vi.advanceTimersByTimeAsync(260)
    expect(onChange).toHaveBeenCalledOnce()
    off()
    await vi.advanceTimersByTimeAsync(500)
    expect(rpc.mock.calls.map(call => JSON.parse(call[1].body).action)).toEqual(['changed', 'changed', 'unwatch'])
  })
})
