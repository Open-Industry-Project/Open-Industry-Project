// Cached source build and diagnostic queries for engine/plc-compiler/src/source_build.rs.
import { blockStats } from './blockStats'
import { controllerCompiler } from './controllerCompiler'
import { compiler, type RustCompiler } from './rustCompiler'
import type { Diagnostic } from './types'

const recent = new WeakMap<RustCompiler, { source: string; bytes?: Uint8Array; issues?: Diagnostic[] | null }>()

/** A completed build also answers a check of the same source. Keep one
 * revision per worker, including a decline for a program needing recovery. */
export function sourceImage(source: string): Uint8Array | undefined {
  const backend = controllerCompiler()
  if (!backend) return
  const last = recent.get(backend)
  if (last?.source === source) return last.bytes
  const bytes = backend.build(source)
  if (bytes) {
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const version = header.getUint32(0, true)
    if (version !== 0x35435453) throw Error('Unknown PLC compiler image')
    const reused = header.getUint32(16, true)
    blockStats.reused += reused
    blockStats.checked += header.getUint32(4, true) - reused
    blockStats.moved += header.getUint32(20, true)
  }
  if (source.length <= 4 * 1024 * 1024) recent.set(backend, { source, bytes })
  return bytes
}

/** True when the last source build for this backend already declined `source`. */
export function cachedBuildFailure(backend: RustCompiler, source: string): boolean {
  const last = recent.get(backend)
  return !!last && last.source === source && !last.bytes
}

/** Record a declined compile so follow-up checks reuse its issues without recompiling. */
export function recordBuildFailure(backend: RustCompiler, source: string): void {
  const last = recent.get(backend)
  if (last?.source === source && !last.bytes) return
  if (source.length <= 4 * 1024 * 1024) recent.set(backend, { source, bytes: undefined })
}

/** Request errors only for the revision the image builder could not compile.
 * A decline without a diagnostic is an explicit unsupported build. */
export function sourceIssues(source: string): Diagnostic[] | undefined {
  const backend = compiler()
  if (!backend) return
  const last = recent.get(backend)
  if (!last || last.source !== source || last.bytes) return
  if (last.issues === undefined) last.issues = backend.issues(source) ?? null
  return last.issues ?? undefined
}
