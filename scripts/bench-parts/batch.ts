import { Bytes, F64, I32 } from '../../src/plc/scanWasmBase'

// run(dt, count) advances one Float64 position per row. The byte column of
// Extend commands follows the positions. Both views stay valid for the run.
function wasmLoop(pages: number) {
  const mod = new Bytes().op(0, 97, 115, 109, 1, 0, 0, 0)
  const section = (id: number, data: Bytes) => mod.u8(id).uleb(data.len).bytes(data)
  section(1, new Bytes().op(1, 0x60, 2, F64, I32, 0))
  section(3, new Bytes().op(1, 0))
  section(5, new Bytes().op(1, 1).uleb(pages).uleb(pages))
  section(7, new Bytes().u8(2).name('run').op(0, 0).name('memory').op(2, 0))
  const code = new Bytes()
    .op(1, 2, I32) // locals 2 and 3 hold the position and command addresses
    .op(0x20, 1, 0x41, 3, 0x74, 0x21, 3) // command base = count << 3
    .op(0x03, 0x40) // loop over the nonempty batch
    .op(0x20, 2)
    .u8(0x44).f64(0).u8(0x44).f64(0.25)
    .op(0x20, 2, 0x2b, 3, 0) // f64.load position
    .u8(0x44).f64(0.5).u8(0x44).f64(-0.5)
    .op(0x20, 3, 0x2d, 0, 0, 0x1b) // i32.load8_u, select velocity
    .op(0x20, 0, 0xa2, 0xa0, 0xa4, 0xa5, 0x39, 3, 0) // integrate, clamp, f64.store
    .op(0x20, 2, 0x41, 8, 0x6a, 0x21, 2)
    .op(0x20, 3, 0x41, 1, 0x6a, 0x21, 3)
    .op(0x20, 1, 0x41, 1, 0x6b, 0x22, 1, 0x0d, 0) // repeat while --count
    .op(0x0b, 0x0b)
  section(10, new Bytes().u8(1).uleb(code.len).bytes(code))
  return new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(mod.done()))).exports as {
    memory: WebAssembly.Memory
    run(dt: number, count: number): void
  }
}

export function cylinders(count: number, wasm: boolean) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected a nonempty batch')
  const module = wasm ? wasmLoop(Math.ceil(9 * count / 65536)) : undefined
  const buffer = module?.memory.buffer ?? new ArrayBuffer(count * 9)
  const x = new Float64Array(buffer, 0, count)
  const extend = new Uint8Array(buffer, count * 8, count)
  function advanceJS(dt: number) {
    for (let i = 0; i < count; i++) {
      x[i] = Math.max(0, Math.min(0.25, x[i]! + (extend[i] ? 0.5 : -0.5) * dt))
    }
  }
  return { x, extend, bytes: buffer.byteLength, advance: module ? (dt: number) => module.run(dt, count) : advanceJS }
}
