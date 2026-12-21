import { expect, it } from 'vitest'
import { installCompiler } from './rustCompiler'
import { wasmCompiler } from './rustCompilerWasm'
import { scanModule } from './scanModule'
import { wasmStats } from './scanWasmBase'
import { controllerImports } from './worldController'

function extractSingleBody(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const base = view.getUint32(8, true)
  const end = view.getUint32(12, true)
  const features = view.getUint32(28, true)
  const scratchStart = features & 2 ? view.getUint32(32, true) : undefined
  for (let i = bytes.length - 8; i >= 4; i--) {
    if (bytes[i] === 0 && bytes[i + 1] === 0x61 && bytes[i + 2] === 0x73 && bytes[i + 3] === 0x6d &&
        bytes[i + 4] === 1 && bytes[i + 5] === 0 && bytes[i + 6] === 0 && bytes[i + 7] === 0 &&
        view.getUint32(i - 4, true) === bytes.length - i) {
      return { base, end, scratchStart, code: bytes.subarray(i) }
    }
  }
  throw Error('Missing PLC Wasm body in image')
}

it('refreshes the PLC arena view when the world grows or moves its allocation', () => {
  const rust = wasmCompiler()
  const restore = installCompiler(rust)
  const page = 65536
  const memory = new WebAssembly.Memory({ initial: 3 })
  const host = controllerImports(() => memory)
  let id = 0
  try {
    const source = 'VAR counter : DINT; END_VAR counter := counter + 1;'
    const { base, end, code } = extractSingleBody(rust.build(source)!)
    expect(host.create(page, 16, page + 1)).toBe(0)
    expect(host.create(page, 16, 0)).toBe(0)
    id = host.create(page, 16, end)
    expect(id).toBeGreaterThan(0)
    new Uint8Array(memory.buffer).set(code)
    expect(host.install(id, -1, 0, code.length)).toBe(0)
    const counter = (at: number) => new Int32Array(memory.buffer, at + base, 1)
    const scan = (at: number, next: number) => {
      expect(host.release(id, at, base, 10_000_000, -1)).toBe(1)
      expect(counter(at)[0]).toBe(next)
    }
    counter(page)[0] = 10
    scan(page, 11)
    scan(page, 12)
    memory.grow(1)
    counter(page)[0] = 41
    scan(page, 42)
    counter(2 * page)[0] = 77
    scan(2 * page, 78)
    expect(counter(page)[0]).toBe(42)
    // Reading page padding here would cross the end of the world memory.
    const last = memory.buffer.byteLength - end
    scan(last, 1)
    scan(last, 2)
    scan(2 * page, 79)
  } finally {
    host.dispose(id)
    restore()
  }
})

it('shares compiled scan bodies across independent controllers after the world reuses its buffer', () => {
  const rust = wasmCompiler()
  const restore = installCompiler(rust)
  const page = 65536
  const memory = new WebAssembly.Memory({ initial: 3 })
  const host = controllerImports(() => memory)
  const ids: number[] = []
  try {
    const source = 'VAR value : DINT; END_VAR value := 3 * value + 17;'
    const { base, end, code: bytes } = extractSingleBody(rust.build(source)!)
    const install = () => {
      const id = host.create(page, 16, end)
      ids.push(id)
      const view = new Uint8Array(memory.buffer, 0, bytes.length)
      view.set(bytes)
      expect(host.install(id, -1, 0, bytes.length)).toBe(0)
      view.fill(0)
      return id
    }
    const a = install()
    memory.grow(1)
    const { compiled, reused } = wasmStats
    const b = install()
    expect(scanModule(bytes).axisKernel).toBe(false)
    expect(wasmStats.reused).toBe(reused + 2)
    expect(wasmStats.compiled).toBe(compiled)
    const left = new Int32Array(memory.buffer, page + base, 1)
    const right = new Int32Array(memory.buffer, 2 * page + base, 1)
    left[0] = 1
    right[0] = -10
    expect(host.release(a, page, base, 10_000_000, -1)).toBe(1)
    expect(host.release(b, 2 * page, base, 10_000_000, -1)).toBe(1)
    expect(host.release(a, page, base, 20_000_000, -1)).toBe(1)
    expect(left[0]).toBe(77)
    expect(right[0]).toBe(-13)
  } finally {
    for (const id of ids) host.dispose(id)
    restore()
  }
})

it('copies compiler temporaries and retained cells past the first page across releases', () => {
  const rust = wasmCompiler()
  const restore = installCompiler(rust)
  const memory = new WebAssembly.Memory({ initial: 16 })
  const host = controllerImports(() => memory)
  const source = `VAR RETAIN Totals : ARRAY[0..19999] OF DINT; END_VAR
    Totals[19999] := Totals[19999] + STRING_TO_INT(LEFT('9876', LIMIT(0,2,4)));`
  let id = 0
  try {
    const { base, end, scratchStart, code } = extractSingleBody(rust.build(source)!)
    expect(end).toBeGreaterThan(65536)
    expect(scratchStart).toBeLessThan(end)
    const at = memory.buffer.byteLength - end
    const total = new DataView(memory.buffer, at + base + 19999 * 4, 4)
    const scratch = new Uint8Array(memory.buffer, at + scratchStart!)
    const load = () => {
      id = host.create(2 * 65536, 16, end)
      new Uint8Array(memory.buffer).set(code)
      expect(host.install(id, -1, 0, code.length)).toBe(0)
      expect(host.release(id, at, base, 10_000_000, -1)).toBe(1)
    }
    total.setInt32(0, 19, true)
    load()
    expect(total.getInt32(0, true)).toBe(117)
    expect(scratch.some(x => x !== 0)).toBe(true)
    host.dispose(id)
    load()
    expect(total.getInt32(0, true)).toBe(215)
    new Uint8Array(memory.buffer, at).fill(0)
    expect(host.release(id, at, base, 20_000_000, -1)).toBe(1)
    expect(total.getInt32(0, true)).toBe(98)
  } finally {
    host.dispose(id)
    restore()
  }
})
