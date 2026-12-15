import type { PartDefinition } from '../../src/core/parts/partApi'
import { Bytes, F64, I32 } from '../../src/plc/scanWasmBase'

export const belt = `definePart({ react(ctx) {
  ctx.setSurfaceSpeed(ctx.readTag('Run') ? 1.5 : 0)
} })`
export const eye = `definePart({ react(ctx) {
  ctx.writeTag('Clear', !ctx.sense('beam').hit)
} })`
export const cylinder = `let x = 0
definePart({ joints: ['rod'], step(ctx) {
  x = Math.max(0, Math.min(0.25, x + (ctx.readTag('Extend') ? 0.5 : -0.5) * ctx.dt))
  ctx.joints.rod = x
} })`

// Each module exports one scalar function. Only the cylinder needs mutable state.
function compile(args: number[], result: number, code: Bytes, state = false) {
  const mod = new Bytes().op(0, 97, 115, 109, 1, 0, 0, 0)
  const section = (id: number, data: Bytes) => mod.u8(id).uleb(data.len).bytes(data)
  section(1, new Bytes().op(1, 0x60, args.length, ...args, 1, result))
  section(3, new Bytes().op(1, 0))
  if (state) section(6, new Bytes().op(1, F64, 1, 0x44).f64(0).u8(0x0b))
  section(7, new Bytes().u8(1).name('run').op(0, 0))
  const body = new Bytes().u8(0).bytes(code).u8(0x0b)
  section(10, new Bytes().u8(1).uleb(body.len).bytes(body))
  return new WebAssembly.Module(new Uint8Array(mod.done()))
}

export function kernels() {
  const speed = compile([I32], F64, new Bytes().u8(0x44).f64(1.5).u8(0x44).f64(0).op(0x20, 0, 0x1b))
  const clear = compile([I32], I32, new Bytes().op(0x20, 0, 0x45))
  const move = compile([I32, F64], F64, new Bytes()
    .u8(0x44).f64(0).u8(0x44).f64(0.25).op(0x23, 0) // lower, upper, position
    .u8(0x44).f64(0.5).u8(0x44).f64(-0.5).op(0x20, 0, 0x1b) // select velocity
    .op(0x20, 1, 0xa2, 0xa0, 0xa4, 0xa5, 0x24, 0, 0x23, 0), true) // integrate, clamp, store and return

  const bind = (mod: WebAssembly.Module) =>
    new WebAssembly.Instance(mod).exports.run as (input: number, dt?: number) => number
  const velocity = bind(speed)
  const isClear = bind(clear)
  return (source: string): PartDefinition => {
    if (source === belt) return { react(ctx) { ctx.setSurfaceSpeed(velocity(+ctx.readTag('Run'))) } }
    if (source === eye) return { react(ctx) { ctx.writeTag('Clear', !!isClear(+ctx.sense('beam').hit)) } }
    if (source !== cylinder) throw new Error('Unknown benchmark fixture')
    const advance = bind(move)
    return { joints: ['rod'], step(ctx) { ctx.joints.rod = advance(+ctx.readTag('Extend'), ctx.dt) } }
  }
}
