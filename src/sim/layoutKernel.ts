import { motionTrig } from '../core/motionTrig'
import { base64ToBytes } from '../core/parts/partAssets'
import { guidedLayoutBytes } from './oipGuidedLayout.generated'

interface Kernel {
  data(words: number): Float64Array
  guided_layout(): number
  level_deck(): number
  pitched_deck(y: number): number
  seams(): number
  oriented(): number
  hull(x: number, y: number, z: number, yaw: number): void
  guard(lo: number, hi: number): number
}

let kernel: Kernel | undefined

export function layoutKernel(): Kernel {
  if (kernel) return kernel
  const module = new WebAssembly.Module(base64ToBytes(guidedLayoutBytes)!)
  const wasm = new WebAssembly.Instance(module, { motion: motionTrig }).exports as unknown as Omit<Kernel, 'data'> & {
    memory: WebAssembly.Memory
    layout_data(words: number): number
  }
  return kernel = {
    ...wasm,
    data(words) {
      const ptr = wasm.layout_data(words)
      return new Float64Array(wasm.memory.buffer, ptr, words)
    },
  }
}

/** Commands share scratch. A solver keeps its own copy of the resulting image. */
export function layoutData(words: number): Float64Array {
  return layoutKernel().data(words)
}
