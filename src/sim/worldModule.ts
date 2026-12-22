/// <reference types="vite/client" />
import { versionedAssetUrl } from '../core/assetVersions'
import { portableMath } from '../core/motionTrig'
import { controllerImports } from '../plc/worldController'
import { ModuleHost, type ModuleHostOptions } from '../plc/moduleHost'
import { replayJsonView } from '../core/replayState'

interface Exports {
  memory: WebAssembly.Memory
  world_reserve(bytes: number): number
  world_catalog(): void
  world_project(): number
  world_command(): number
  world_pump(): number
  world_refresh(ageMs: number, intervalMs: number, coarse: 0 | 1): 0 | 1
  world_instance_step(id: number, steps: number): number
  world_instance_motion(id: number): number
}

let compiled: Promise<WebAssembly.Module> | undefined

async function compile() {
  if (import.meta.env.SSR) {
    const { default: url } = await import('../../engine/world/web/oipWorld.wasm?inline&url')
    const raw = atob(url.slice(url.indexOf(',') + 1))
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    return WebAssembly.compile(bytes)
  }
  const { default: url } = await import('../../engine/world/web/oipWorld.wasm?url')
  const r = await fetch(versionedAssetUrl(url))
  if (!r.ok) throw Error(`Could not load simulation engine (${r.status})`)
  return r.headers.get('content-type')?.startsWith('application/wasm')
    ? WebAssembly.compileStreaming(r)
    : WebAssembly.compile(await r.arrayBuffer())
}

export function warmWorldModule() {
  return compiled ??= compile().catch(error => { compiled = undefined; throw error })
}

/** A fresh instance isolates all world state, controller memories, and callbacks
 * for one run. The same bytes cross the worker pipe on desktop. */
export async function openWorld(receive: (packet: Uint8Array) => void, now = () => performance.now(), moduleOptions?: ModuleHostOptions) {
  function publish(at: number, count: number, size: number) {
    const buffer = api.memory.buffer
    const spans = new Uint32Array(buffer, at >>> 0, count * 2)
    const packet = new Uint8Array(size)
    new DataView(packet.buffer).setUint32(0, spans[1]!, true)
    let offset = 4
    for (let i = 0; i < count; i++) {
      const bytes = new Uint8Array(buffer, spans[i * 2]!, spans[i * 2 + 1]!)
      packet.set(bytes, offset)
      offset += bytes.length
    }
    if (offset !== size) throw Error('Invalid world packet')
    receive(packet)
  }
  const modules = new ModuleHost(() => api.memory, moduleOptions)
  const engine = await warmWorldModule()
  const module = new WebAssembly.Instance(engine, {
    world: { now, publish },
    motion: portableMath,
    controller: { ...controllerImports(() => api.memory), ...modules.imports },
  })
  const api = module.exports as unknown as Exports
  function write(bytes: Uint8Array) {
    const at = api.world_reserve(bytes.byteLength) >>> 0
    if (!at) throw Error('Invalid world command size')
    new Uint8Array(api.memory.buffer, at, bytes.byteLength).set(bytes)
  }
  function command(bytes: Uint8Array) {
    write(bytes)
    if (!api.world_command()) throw Error('World command failed')
  }
  return {
    catalog(bytes: Uint8Array) {
      write(bytes)
      api.world_catalog()
    },
    project(bytes: Uint8Array) {
      write(bytes)
      if (!api.world_project()) throw Error('World project failed')
    },
    command,
    send: (message: object) => command(replayJsonView(message)),
    stepInstance: (id: number, steps: number) => !!api.world_instance_step(id, steps),
    instanceMotion(id: number) {
      const at = api.world_instance_motion(id) >>> 0
      if (!at) return
      // Rust owns one scratch image until the next call. Give the consumer
      // one aligned, independent copy of both columns.
      const memory = api.memory.buffer
      const count = new Uint32Array(memory, at, 1)[0]!
      const data = memory.slice(at + 4, at + 4 + 32 * count)
      if (data.byteLength !== count * 32) throw Error('Invalid project motion image')
      return { ids: new Uint32Array(data, 0, count), poses: new Float32Array(data, 4 * count, 7 * count) }
    },
    /** Before a command that can start a controller module. Its thread cannot start while the command runs. */
    async prepareModules() {
      // An engine built before it could run one would run an empty program instead.
      if (!WebAssembly.Module.imports(engine).some(i => i.name === 'module_new'))
        throw Error('This build of the simulation engine does not run controller modules. Run npm run build-engine -- --world')
      await modules.prepare()
    },
    closeModules: () => modules.close(),
    pump: () => api.world_pump(),
    refresh: (frameMs: number, intervalMs: number, coarse = false) =>
      !!api.world_refresh(now() - frameMs, intervalMs, coarse ? 1 : 0),
  }
}
