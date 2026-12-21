import { axisWasmUrl } from './oipAxis.generated'
import { cargoGeometryWasmUrl } from './oipCargoGeometry.generated'
import { componentsWasmUrl } from './oipComponents.generated'
import { drawingWasmUrl } from './oipDrawing.generated'
import { flowWasmUrl } from './oipFlow.generated'
import { motionWasmUrl } from './oipMotion.generated'
import { observationsWasmUrl } from './oipObservations.generated'
import { partGeometryWasmUrl } from './oipPartGeometry.generated'
import { recordingWasmUrl } from './oipRecording.generated'
import { robotWasmUrl } from './oipRobot.generated'
import { runtimeWasmUrl } from './oipRuntime.generated'
import { signalsWasmUrl } from './oipSignals.generated'

interface ResponseLike {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
}

interface NodeFs {
  existsSync(path: string | object): boolean
  readFileSync(path: string | object): Uint8Array
}

declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object
  compile(bytes: ArrayBuffer): Promise<object>
  compileStreaming?(response: ResponseLike): Promise<object>
}

declare const fetch: ((url: string) => Promise<ResponseLike>) | undefined
declare const URL: new (input: string, base?: string) => object
declare function atob(data: string): string

const CORE_WASM = {
  motion: { file: 'oipMotion.wasm', url: motionWasmUrl },
  runtime: { file: 'oipRuntime.wasm', url: runtimeWasmUrl },
  axis: { file: 'oipAxis.wasm', url: axisWasmUrl },
  robot: { file: 'oipRobot.wasm', url: robotWasmUrl },
  recording: { file: 'oipRecording.wasm', url: recordingWasmUrl },
  signals: { file: 'oipSignals.wasm', url: signalsWasmUrl },
  components: { file: 'oipComponents.wasm', url: componentsWasmUrl },
  drawing: { file: 'oipDrawing.wasm', url: drawingWasmUrl },
  'cargo-geometry': { file: 'oipCargoGeometry.wasm', url: cargoGeometryWasmUrl },
  observations: { file: 'oipObservations.wasm', url: observationsWasmUrl },
  flow: { file: 'oipFlow.wasm', url: flowWasmUrl },
  'part-geometry': { file: 'oipPartGeometry.wasm', url: partGeometryWasmUrl },
} as const

export type CoreWasmName = keyof typeof CORE_WASM
const ALL_CORE_WASM = Object.keys(CORE_WASM) as readonly CoreWasmName[]

const compiled = new Map<CoreWasmName, object>()
const pending = new Map<CoreWasmName, Promise<object>>()

function nodeFs(): NodeFs | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?(id: string): unknown } }).process
  return proc?.getBuiltinModule?.('node:fs') as NodeFs | undefined
}

function decodeDataUrl(url: string): Uint8Array | undefined {
  if (!url.startsWith('data:')) return undefined
  const comma = url.indexOf(',')
  if (comma < 0) return undefined
  const raw = atob(url.slice(comma + 1))
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function readNodeWasm(fs: NodeFs, name: CoreWasmName, file: string, url: string): Uint8Array {
  const inline = decodeDataUrl(url)
  if (inline) return inline
  const base = (import.meta as { url?: string }).url
  if (base) {
    const direct = new URL('../../engine/' + name + '/web/' + file, base)
    if (fs.existsSync(direct)) return fs.readFileSync(direct)
    if (url.startsWith('/assets/')) {
      const bundled = new URL('.' + url, base)
      if (fs.existsSync(bundled)) return fs.readFileSync(bundled)
    }
  }
  const cwd = (globalThis as { process?: { cwd?(): string } }).process?.cwd?.()
  if (cwd) {
    const repoPath = cwd + '/engine/' + name + '/web/' + file
    if (fs.existsSync(repoPath)) return fs.readFileSync(repoPath)
  }
  throw Error('Could not locate core Wasm module ' + file)
}

async function fetchAndCompile(name: CoreWasmName): Promise<object> {
  const { url } = CORE_WASM[name]
  if (typeof fetch !== 'function') throw Error('Cannot fetch core Wasm module ' + name)
  const response = await fetch(url)
  if (!response.ok) throw Error(`Could not load core Wasm module ${name} (${response.status})`)
  const mod = WebAssembly.compileStreaming && response.headers.get('content-type')?.startsWith('application/wasm')
    ? await WebAssembly.compileStreaming(response)
    : await WebAssembly.compile(await response.arrayBuffer())
  compiled.set(name, mod)
  return mod
}

/**
 * Compile core Wasm assets asynchronously in browsers and workers so their
 * binaries stay out of the eager JS bundle. In Node, modules compile
 * synchronously on demand from disk.
 */
export function prepareCoreWasm(names: readonly CoreWasmName[] = ALL_CORE_WASM): Promise<void> {
  if (nodeFs()) return Promise.resolve()
  const jobs: Promise<object>[] = []
  for (const name of names) {
    if (compiled.has(name)) continue
    let job = pending.get(name)
    if (!job) {
      job = fetchAndCompile(name).catch((error) => {
        if (pending.get(name) === job) pending.delete(name)
        throw error
      })
      pending.set(name, job)
    }
    jobs.push(job)
  }
  return jobs.length ? Promise.all(jobs).then(() => {}) : Promise.resolve()
}

/** Return a compiled core Wasm module, loading synchronously from disk in Node. */
export function coreWasmModule(name: CoreWasmName): object {
  const existing = compiled.get(name)
  if (existing) return existing
  const fs = nodeFs()
  if (fs) {
    const { file, url } = CORE_WASM[name]
    const mod = new WebAssembly.Module(readNodeWasm(fs, name, file, url))
    compiled.set(name, mod)
    return mod
  }
  throw Error(`Core Wasm module "${name}" is not ready. Await prepareCoreWasm() first.`)
}
