import { wasmStats } from './scanWasmBase'

interface ScanModule {
  module: WebAssembly.Module
  axisKernel: boolean
}

// Only code is shared. Each controller supplies its own imports, arena and clock.
const LIMIT = 4 * 1024 * 1024
const entries = new Map<number, { bytes: Uint8Array; code: ScanModule }>()
let retained = 0

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function evict(key: number): void {
  retained -= entries.get(key)!.bytes.length
  entries.delete(key)
}

/** The compiler emits complete modules. The hash only selects a candidate. */
export function scanModule(bytes: Uint8Array): ScanModule {
  let key = 2166136261
  for (let i = 0; i < bytes.length; i++) key = Math.imul(key ^ bytes[i]!, 16777619)
  const previous = entries.get(key)
  if (previous && same(bytes, previous.bytes)) {
    entries.delete(key)
    entries.set(key, previous)
    wasmStats.reused++
    return previous.code
  }
  const module = new WebAssembly.Module(bytes as BufferSource)
  const axisKernel = WebAssembly.Module.imports(module).some(i => i.module === 'e' && i.name === 'blk_AXIS_KERNEL')
  const code = { module, axisKernel }
  wasmStats.compiled++
  if (bytes.length <= LIMIT) {
    if (previous) evict(key)
    // The caller may reuse the source range or grow the world's memory.
    entries.set(key, { bytes: new Uint8Array(bytes), code })
    retained += bytes.length
    while (entries.size > 2048 || retained > LIMIT) evict(entries.keys().next().value!)
  }
  return code
}
