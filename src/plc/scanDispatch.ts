import { runtimeInstance } from '../core/runtimeModule'

// The same runtime serves grouped controllers and individual releases.
// These operations match engine/runtime/src/plc/dispatch.rs.
export enum Dispatch {
  Bind = 1, Link, Parameter, Force, Hold, Body,
  Network, Running, Controller, Fault, Publish,
}

interface Kernel {
  memory: WebAssembly.Memory
  plc_cycle(bound: boolean, links: number, parameters: number, forces: number, held: boolean, release: boolean): void
  plc_members(count: number): number
  plc_group(network: boolean, initial: boolean, dirty: boolean): boolean
}

type Call = (op: Dispatch, index: number) => number

export function dispatchKernel(phase: Call) {
  const wasm = runtimeInstance({ phase }) as Kernel
  return {
    plc_cycle: wasm.plc_cycle,
    group(roles: Uint8Array) {
      const ptr = wasm.plc_members(roles.length)
      new Uint8Array(wasm.memory.buffer, ptr, roles.length).set(roles)
      return wasm.plc_group
    },
  }
}
