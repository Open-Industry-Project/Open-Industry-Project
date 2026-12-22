// What a controller module may import (docs/controller-module.md), for each host that runs one in JavaScript.
import { portableMath } from '../core/motionTrig'
import { ModuleError, ModuleFault } from './moduleManifest'
import { moduleWasi, WASI_MODULE, WasiExit, type WasiHost } from './moduleWasi'

const round = (x: number): number => (x < 0 ? -Math.floor(-x + 0.5) : Math.floor(x + 0.5))
const MATH: Readonly<Record<string, (...a: number[]) => number>> = {
  sin: (x) => portableMath.sin(x!), cos: (x) => portableMath.cos(x!), tan: (x) => portableMath.tan(x!),
  asin: (x) => portableMath.asin(x!), acos: (x) => portableMath.acos(x!), atan: (x) => portableMath.atan(x!), atan2: (y, x) => portableMath.atan2(y!, x!),
  exp: (x) => portableMath.exp(x!), log: (x) => portableMath.log(x!), log10: (x) => portableMath.log10(x!), pow: (x, y) => portableMath.pow(x!, y!),
  fmod: (x, y) => x! % y!, round: (x) => round(x!),
}
const FAULTS: Readonly<Record<number, string>> = { 1: 'division by zero', 2: 'array index out of bounds' }

/** Throws a ModuleError when `module` asks for anything else. */
export function moduleImports(module: WebAssembly.Module, host: WasiHost) {
  // (a byte order mark is a character of the text, so it is kept)
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const text = (at: number, length: number): string => {
    const bytes = new Uint8Array(host.memory().buffer)
    return decoder.decode(bytes.slice(at >>> 0, (at >>> 0) + Math.min(length >>> 0, 1000)))
  }
  const provided: Record<string, (...a: number[]) => unknown> = {
    now_ns: () => host.now(),
    print: () => {},
    fault: (code, at, length) => {
      throw new ModuleFault([FAULTS[code!] ?? `fault ${String(code)}`, text(at!, length!)].filter((s) => s !== '').join(' at '))
    },
  }
  for (const [n, f] of Object.entries(MATH)) {
    provided[n] = f
    provided[n + 'f'] = (...a) => Math.fround(f(...a))
  }
  const wasi = moduleWasi(host)
  const oip: Record<string, (...a: number[]) => unknown> = {}
  const system: Record<string, (...a: (number | bigint)[]) => unknown> = {}
  for (const i of WebAssembly.Module.imports(module)) {
    if (i.module === WASI_MODULE && i.kind === 'function') system[i.name] = wasi.provide(i.name)
    else if (i.module !== 'oip' || i.kind !== 'function' || !Object.hasOwn(provided, i.name)) throw new ModuleError(`the module imports ${i.module}.${i.name}, which this app does not provide`)
    else oip[i.name] = provided[i.name]!
  }
  const imports: WebAssembly.Imports = Object.keys(system).length > 0 ? { oip, [WASI_MODULE]: system } : { oip }
  return {
    imports,
    wasi,
    /** What a module's code threw, as its fault, with the first line it wrote while it ran. */
    faultOf(e: unknown): Error {
      if (e instanceof ModuleFault) return e
      const said = wasi.said()
      const what = e instanceof WasiExit ? e.message : `the program stopped: ${e instanceof Error ? e.message : String(e)}`
      return new ModuleFault(said === '' ? what : `${what} (${said})`)
    },
  }
}
