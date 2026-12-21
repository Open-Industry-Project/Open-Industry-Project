import { coreWasmModule } from './wasmStore'

declare const WebAssembly: {
  Instance: new (module: object, imports: { env: object }) => { exports: unknown }
}

function unavailable(): never {
  throw Error('Unexpected runtime callback')
}

export function runtimeInstance(callbacks: {
  phase?: (op: number, a: number, b: number) => number
  now?: () => number
  plc_tick?: (index: number, dt: number, release: number, behind: number) => number
}) {
  return new WebAssembly.Instance(coreWasmModule('runtime'), {
    env: { phase: unavailable, now: unavailable, plc_tick: unavailable, ...callbacks },
  }).exports
}
