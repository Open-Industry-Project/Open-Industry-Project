import { coreWasmModule } from '../core/wasmStore'

/** Output byte offsets matching `oip_plc_compiler::axis_kernel_offsets()`. */
export const AXIS_KERNEL_OFFSETS = [0, 4, 8, 12, 16, 20, 24, 32, 40, 42, 43] as const

interface AxisArenaViews {
  readonly I16: Int16Array
  readonly I32: Int32Array
  readonly F64: Float64Array
  readonly U8: Uint8Array
}

interface AxisModule {
  memory: WebAssembly.Memory
  axis_call(base: number, cmd: number, pos: number, vel: number, acc: number, dec: number, buffered: number,
    limits: number, high: number, low: number, limitDec: number, now: number): number
  axis_capture(): number
  axis_buffer(size: number): number
  axis_restore(): number
}

/** A controller owns one instance shared by its tasks and forced bodies. */
export class MotionChannels {
  private module?: AxisModule
  private output?: Float64Array

  get active() { return !!this.module }

  clear() {
    this.module = undefined
    this.output = undefined
  }

  private instance() {
    if (!this.module) {
      this.module = new WebAssembly.Instance(coreWasmModule('axis') as WebAssembly.Module).exports as unknown as AxisModule
    }
    return this.module
  }

  capture() {
    const m = this.module
    if (!m) return
    const size = m.axis_capture()
    const at = m.axis_buffer(size)
    return new Uint8Array(m.memory.buffer, at, size).slice()
  }

  restore(bytes: Uint8Array) {
    const m = this.instance()
    const at = m.axis_buffer(bytes.length)
    new Uint8Array(m.memory.buffer, at, bytes.length).set(bytes)
    if (!m.axis_restore()) throw Error('Invalid PLC motion checkpoint')
  }

  call(base: number, cmd: number, pos: number, vel: number, acc: number, dec: number, buffered: number,
    limits: number, high: number, low: number, limitDec: number, now: number) {
    const m = this.instance()
    const at = m.axis_call(base, cmd, pos, vel, acc, dec, buffered, limits, high, low, limitDec, now)
    if (!at) throw Error('PLC motion command buffer is full')
    // Queue growth or a checkpoint can replace the memory buffer.
    if (this.output?.buffer !== m.memory.buffer) this.output = new Float64Array(m.memory.buffer, at, 11)
    return this.output
  }
}

/** Copy the Rust output record into the compiled block at its declared offsets. */
export function blocksOver(a: AxisArenaViews | ArrayBuffer, channels: MotionChannels) {
  const views: AxisArenaViews = a instanceof ArrayBuffer
    ? { I16: new Int16Array(a), I32: new Int32Array(a), F64: new Float64Array(a), U8: new Uint8Array(a) }
    : a
  const { I16, I32, F64, U8 } = views
  const [cmdId, curCmd, doneCmd, qLo, qHi, state, x, vel, err, powered, homed] = AXIS_KERNEL_OFFSETS
  return {
    blk_AXIS_KERNEL(b: number, cmd: number, p: number, v: number, acc: number, dec: number, buffered: number,
      limits: number, high: number, low: number, limitDec: number, now: number) {
      const out = channels.call(b, cmd, p, v, acc, dec, buffered, limits, high, low, limitDec, now)
      I32[(b + cmdId) >> 2] = out[0]!
      I32[(b + curCmd) >> 2] = out[1]!
      I32[(b + doneCmd) >> 2] = out[2]!
      I32[(b + qLo) >> 2] = out[3]!
      I32[(b + qHi) >> 2] = out[4]!
      I16[(b + state) >> 1] = out[5]!
      F64[(b + x) >> 3] = out[6]!
      F64[(b + vel) >> 3] = out[7]!
      I16[(b + err) >> 1] = out[8]!
      U8[b + powered] = out[9]!
      U8[b + homed] = out[10]!
    },
  }
}
