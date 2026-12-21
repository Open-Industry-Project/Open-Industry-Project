import { coreWasmModule } from './wasmStore'

declare const WebAssembly: {
  Instance: new (module: object, imports: { replay: ReplayHost }) => { exports: unknown }
}

export interface ReplayHost {
  tick(check: number, expected: number, compare: number): number
  input(index: number): void
  world(): number
  checkpoint(step: number, next: number, checked: number): void
  probe(step: number): void
  difference(step: number, plc: number): void
}

// Codec and history instances do not have a live run.
function inactive(): never { throw Error('No replay host') }
const noReplay: ReplayHost = {
  tick: inactive, input: inactive, world: inactive, checkpoint: inactive, probe: inactive, difference: inactive,
}

let instance: unknown

/** A history owns its Rust storage. Discarding it releases the high water allocation. */
export function recordingInstance(replay: ReplayHost = noReplay): unknown {
  return new WebAssembly.Instance(coreWasmModule('recording'), { replay }).exports
}

/** The encoder, playback and seek routines share one memory per worker. */
export function replayModule(): unknown {
  return instance ??= recordingInstance()
}
