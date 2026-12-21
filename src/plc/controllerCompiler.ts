import { compiler, installCompiler, canAutoInstallCompiler, type RustCompiler } from './rustCompiler'

// Vite's headless tools can construct a controller synchronously on first use.
// The browser loads these bytes on demand. Workers install their own backend.
const headless = (import.meta as ImportMeta & { env?: { SSR?: boolean } }).env?.SSR && canAutoInstallCompiler()
  ? (await import('./rustCompilerWasm')).wasmCompiler
  : undefined

export function controllerCompiler(): RustCompiler | undefined {
  if (canAutoInstallCompiler() && headless) installCompiler(headless())
  return compiler()
}

let preparing: Promise<void> | undefined

export function programCompilerReady(): boolean {
  return !!controllerCompiler()
}

/** Install a compiler in this realm without checking any program text. */
export function prepareProgramCompiler(): Promise<void> {
  if (compiler()) return Promise.resolve()
  return preparing ??= import('./rustCompilerWasm')
    .then(({ prepareWasmCompiler }) => prepareWasmCompiler())
    .then(backend => { if (!compiler()) installCompiler(backend) })
    .finally(() => { preparing = undefined })
}
