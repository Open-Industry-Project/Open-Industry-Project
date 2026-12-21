import { signalInstance } from '../signalModule'

// Operations exported by engine/signals/src/reload.rs.
export const enum Reload {
  Successors = 1, Outputs, Drive, Logic, Package, Links, Placement,
}

interface ReloadKernel {
  memory: { buffer: ArrayBuffer }
  reload_buffer(words: number): number
  reload_plan(mode: number): number
}

let wasm: ReloadKernel | undefined

/** Only edit-time data crosses this boundary. A separate instance keeps the
 * signal image and borrowed device buffers valid when scratch memory grows. */
export function reloadPlan(mode: Reload, data: Float64Array): number {
  const kernel = wasm ??= signalInstance() as ReloadKernel
  const start = kernel.reload_buffer(data.length)
  new Float64Array(kernel.memory.buffer, start, data.length).set(data)
  const result = kernel.reload_plan(mode)
  // Matching and logic migration write into the request. Rust can grow memory.
  if (mode === Reload.Successors || mode === Reload.Logic)
    data.set(new Float64Array(kernel.memory.buffer, start, data.length))
  if (result < 0) throw Error('Invalid part reload request')
  return result
}

/** IDs are local to one comparison. Zero represents a missing name. */
export function reloadNames() {
  const names = new Map<string, number>()
  return (name: string) => {
    let id = names.get(name)
    if (id === undefined) names.set(name, id = names.size + 1)
    return id
  }
}
