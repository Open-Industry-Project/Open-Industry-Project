import { afterEach, expect, it, vi } from 'vitest'
import { cancelPreparation, moduleFor, prepareView } from '../wgpu/load'

// Hold both responses until the browser has requested the bindings and the binary.
// A sequential load adds a full network round trip on the first visit.
const modules = vi.hoisted(() => {
  function target() {
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const bindings = { default: vi.fn(), Viewer: class {}, gpu_errors: vi.fn() }
    return { bind: vi.fn(async () => { await wait; return bindings }), release, bindings }
  }
  return { WebGPU: target(), WebGL: target() }
})
vi.mock('../../../engine/renderer/web/oip_renderer.js', modules.WebGPU.bind)
vi.mock('../../../engine/renderer/web/oip_webgl.js', modules.WebGL.bind)

afterEach(() => {
  cancelPreparation()
  vi.unstubAllGlobals()
})

it.each(['WebGPU', 'WebGL'] as const)('loads %s bindings and Wasm together and retries an interrupted preload', async backend => {
  const target = modules[backend]
  const other = modules[backend === 'WebGPU' ? 'WebGL' : 'WebGPU']
  const otherRequests = other.bind.mock.calls.length
  const response = new Response()
  let send!: () => void
  const binary = new Promise<Response>(resolve => { send = () => resolve(response) })
  const fetch = vi.fn((_url: URL) => binary)
  vi.stubGlobal('fetch', fetch)
  const pending = moduleFor(backend)
  try {
    expect(moduleFor(backend)).toBe(pending)
    await vi.waitFor(() => {
      expect(target.bind).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledOnce()
    })
    expect(target.bindings.default).not.toHaveBeenCalled()
    const file = backend === 'WebGPU' ? 'oip_renderer_bg.wasm' : 'oip_webgl_bg.wasm'
    expect(fetch.mock.calls[0]![0].pathname.endsWith('/' + file)).toBe(true)
  } finally {
    send()
    target.release()
  }
  expect(await pending).toBe(target.bindings.Viewer)
  expect(moduleFor(backend)).toBe(pending)
  expect(target.bindings.default).toHaveBeenCalledExactlyOnceWith({ module_or_path: response })
  expect(other.bind).toHaveBeenCalledTimes(otherRequests)

  cancelPreparation()
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response())
  await expect(moduleFor(backend)).rejects.toThrow('503')
  expect(await moduleFor(backend)).toBe(target.bindings.Viewer)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('delivers a failed speculative fetch to the first mount and retries on the next attempt', async () => {
  modules.WebGPU.release()
  vi.stubGlobal('location', { search: '?webgpu' })
  vi.stubGlobal('navigator', { gpu: {} })
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response())
  vi.stubGlobal('fetch', fetch)

  await expect(prepareView()).rejects.toThrow('503')
  await expect(moduleFor('WebGPU')).rejects.toThrow('503')
  expect(fetch).toHaveBeenCalledOnce()
  expect(await moduleFor('WebGPU')).toBe(modules.WebGPU.bindings.Viewer)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('imports the view chunk before core Wasm modules are compiled', async () => {
  const prepareCoreWasm = vi.fn(() => Promise.resolve())
  vi.resetModules()
  vi.doMock('../../core/wasmStore', () => ({
    prepareCoreWasm,
    coreWasmModule(name: string) {
      throw new Error(`Core Wasm module "${name}" is not ready. Await prepareCoreWasm() first.`)
    },
  }))
  try {
    const { createView } = await import('../wgpu/view')
    expect(typeof createView).toBe('function')

    const abort = new AbortController()
    abort.abort()
    expect(await createView({} as HTMLElement, { onFrame() {}, onError() {}, presenting: () => false }, abort.signal, false)).toBeNull()
    expect(prepareCoreWasm).toHaveBeenCalledWith(['drawing', 'motion'])
  } finally {
    vi.doUnmock('../../core/wasmStore')
    vi.resetModules()
  }
})
