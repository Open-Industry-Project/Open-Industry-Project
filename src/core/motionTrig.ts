import { coreWasmModule } from './wasmStore'

type Trig = Pick<typeof Math, 'sin' | 'cos' | 'atan2'>
type Transcendental = Pick<
  typeof Math,
  | 'sin' | 'cos' | 'tan' | 'asin' | 'acos' | 'atan' | 'atan2'
  | 'exp' | 'expm1' | 'log' | 'log10' | 'log1p' | 'log2'
  | 'pow' | 'cbrt' | 'sinh' | 'cosh' | 'tanh' | 'asinh' | 'acosh' | 'atanh'
>

interface MotionKernel extends Trig {
  workspace(words: number): Float64Array
  rig_solve(links: number, scale: number, incline: number, flags: number): number
  rig_local(incline: number): number
  rig_aim(): number
}

interface WasmKernel extends Omit<MotionKernel, 'workspace'>, Transcendental {
  memory: { buffer: ArrayBuffer; grow(pages: number): number }
  rig_base(): number
}

// Core has no browser types. Both hosts supply the same standard Wasm API.
declare const WebAssembly: {
  Instance: new (module: object) => { exports: WasmKernel }
}

let wasmCompiled: WasmKernel | undefined
function wasmMotion(): WasmKernel {
  if (wasmCompiled) return wasmCompiled
  return wasmCompiled = new WebAssembly.Instance(coreWasmModule('motion')).exports
}

let compiled: MotionKernel | undefined
export function motionKernel(): MotionKernel {
  if (compiled) return compiled
  const wasm = wasmMotion()
  return compiled = {
    ...wasm,
    workspace(words) {
      const base = wasm.rig_base()
      const bytes = base + words * 8 - wasm.memory.buffer.byteLength
      if (bytes > 0) wasm.memory.grow(Math.ceil(bytes / 65536))
      return new Float64Array(wasm.memory.buffer, base)
    },
  }
}

// A one-bit difference in a heading can accumulate in a wheel or change
// the gripper position. Scripts, PLC math, and the host share the same libm routines.
// Preserve signed zero and skip initialization for unrotated equipment.
export const motionTrig: Trig = Object.freeze({
  sin: Object.freeze((x: number) => x === 0 ? x : motionKernel().sin(x)),
  cos: Object.freeze((x: number) => x === 0 ? 1 : motionKernel().cos(x)),
  atan2: Object.freeze((y: number, x: number) => motionKernel().atan2(y, x)),
})

export const portableMath: Transcendental = Object.freeze({
  sin: motionTrig.sin,
  cos: motionTrig.cos,
  tan: Object.freeze((x: number) => x === 0 ? x : wasmMotion().tan(x)),
  asin: Object.freeze((x: number) => x === 0 ? x : wasmMotion().asin(x)),
  acos: Object.freeze((x: number) => wasmMotion().acos(x)),
  atan: Object.freeze((x: number) => x === 0 ? x : wasmMotion().atan(x)),
  atan2: motionTrig.atan2,
  exp: Object.freeze((x: number) => x === 0 ? 1 : wasmMotion().exp(x)),
  expm1: Object.freeze((x: number) => x === 0 ? x : wasmMotion().expm1(x)),
  log: Object.freeze((x: number) => wasmMotion().log(x)),
  log10: Object.freeze((x: number) => wasmMotion().log10(x)),
  log1p: Object.freeze((x: number) => x === 0 ? x : wasmMotion().log1p(x)),
  log2: Object.freeze((x: number) => wasmMotion().log2(x)),
  pow: Object.freeze((x: number, y: number) => wasmMotion().pow(x, y)),
  cbrt: Object.freeze((x: number) => x === 0 ? x : wasmMotion().cbrt(x)),
  sinh: Object.freeze((x: number) => x === 0 ? x : wasmMotion().sinh(x)),
  cosh: Object.freeze((x: number) => x === 0 ? 1 : wasmMotion().cosh(x)),
  tanh: Object.freeze((x: number) => x === 0 ? x : wasmMotion().tanh(x)),
  asinh: Object.freeze((x: number) => x === 0 ? x : wasmMotion().asinh(x)),
  acosh: Object.freeze((x: number) => wasmMotion().acosh(x)),
  atanh: Object.freeze((x: number) => x === 0 ? x : wasmMotion().atanh(x)),
})
