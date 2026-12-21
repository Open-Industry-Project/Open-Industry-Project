// The Rust compiler numbers table slots. Bind each body, the held-value
// helpers and the scan clock to the controller's memory.

/** what was written, for a bench to report */
export const wasmStats = { bodies: 0, bytes: 0, emitMs: 0, compiled: 0, reused: 0 }

/** a body as the module exports it: the instance's address, the scan's time, the frame's address */
export type WasmBody = (b: number, now: number, m: number) => void

export interface Link {
  table: WebAssembly.Table
  /** One nanosecond clock per controller. A shared f64 global avoids truncation
   *  of large timestamps at the browser's Wasm call boundary. */
  clock: WebAssembly.Global
}

export const links = new WeakMap<WebAssembly.Memory, Link>()
const memories = new WeakMap<ArrayBuffer, WebAssembly.Memory>()

export function registerMemory(memory: WebAssembly.Memory): void {
  memories.set(memory.buffer, memory)
}

export function memoryOfBuffer(buffer: ArrayBuffer): WebAssembly.Memory | undefined {
  return memories.get(buffer)
}

export function linkOf(memory: WebAssembly.Memory): Link {
  let link = links.get(memory)
  if (!link) {
    link = {
      table: new WebAssembly.Table({ element: 'anyfunc', initial: 16 }),
      clock: new WebAssembly.Global({ value: 'f64', mutable: true }, 0),
    }
    links.set(memory, link)
  }
  return link
}
