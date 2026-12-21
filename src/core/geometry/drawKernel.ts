import { flexStations } from '../conveyor/flexPath'
import { splitHexAlpha } from '../math'
import { motionKernel } from '../motionTrig'
import { coreWasmModule } from '../wasmStore'
import type { GeometryContext, ParamValue } from '../parts/partApi'
import type { DrawProgram } from './procedural'

interface Kernel {
  drawBuild(state: Float64Array, code: Uint32Array, commands: Uint32Array, grid: Float64Array, meshes: Uint32Array): Float64Array
  meshShape(mode: number, data: Float64Array): Float64Array
  meshNormals(vertices: Float32Array, indices: Uint32Array): boolean
}

interface Wasm {
  memory: { buffer: ArrayBuffer }
  mesh_values(length: number): number
  mesh_words(length: number): number
  mesh_vertices(length: number): number
  mesh_result(): number
  draw_build(state: number, code: number, commands: number): number
  mesh_shape(mode: number): number
  mesh_normals(): number
}

declare const WebAssembly: {
  Instance: new (module: object, imports: { motion: Pick<typeof Math, 'sin' | 'cos' | 'atan2'> }) => { exports: Wasm }
}

function createKernel(): Kernel {
  const wasm = new WebAssembly.Instance(coreWasmModule('drawing'), { motion: motionKernel() }).exports

  // Take views only after all allocations. Any resize can grow Wasm memory.
  function result(n: number) {
    return new Float64Array(wasm.memory.buffer, wasm.mesh_result(), n)
  }

  return {
    drawBuild(state, code, commands, grid, meshes) {
      const numbers = wasm.mesh_values(state.length + grid.length)
      const words = wasm.mesh_words(code.length + commands.length + meshes.length)
      const f = new Float64Array(wasm.memory.buffer, numbers, state.length + grid.length)
      f.set(state)
      f.set(grid, state.length)
      const u = new Uint32Array(wasm.memory.buffer, words, code.length + commands.length + meshes.length)
      u.set(code)
      u.set(commands, code.length)
      u.set(meshes, code.length + commands.length)
      return result(wasm.draw_build(state.length, code.length, commands.length))
    },
    meshShape(mode, data) {
      const ptr = wasm.mesh_values(data.length)
      new Float64Array(wasm.memory.buffer, ptr, data.length).set(data)
      return result(wasm.mesh_shape(mode))
    },
    meshNormals(vertices, indices) {
      const ptr = wasm.mesh_vertices(vertices.length)
      const ids = wasm.mesh_words(indices.length)
      const rows = new Float32Array(wasm.memory.buffer, ptr, vertices.length)
      rows.set(vertices)
      new Uint32Array(wasm.memory.buffer, ids, indices.length).set(indices)
      if (!wasm.mesh_normals()) return false
      vertices.set(rows)
      return true
    },
  }
}

let kernel: Kernel | undefined

// A drawing that fails returns a status. A throw is a trap, which leaves the module unusable, so drop it.
function use<T>(call: (kernel: Kernel) => T): T {
  try {
    return call(kernel ??= createKernel())
  } catch (e) {
    kernel = undefined
    throw e
  }
}

export function meshNormals(vertices: Float32Array, indices: Uint32Array): boolean {
  return use(k => k.meshNormals(vertices, indices))
}

// Results borrow the workspace. Decode them before the next operation or callback.
export function meshShape(mode: number, data: Float64Array): Float64Array {
  return use(k => k.meshShape(mode, data))
}

const HEADER = 3 // pitch, head, tail

// With frozen intrinsics the iterable constructor walks every word.
function words(data: readonly number[]): Uint32Array {
  const column = new Uint32Array(data.length)
  column.set(data)
  return column
}

// The compiler owns its program. Keep the constant columns across placements.
export function packDrawing({ code, commands, meshes }: DrawProgram) {
  return {
    code: words(code),
    commands: words(commands),
    meshes: words(meshes.map(mesh => +!!mesh.instanced | (+!!mesh.omitEmpty << 1))),
  }
}

export function buildDrawing(program: DrawProgram, params: Readonly<Record<string, ParamValue>>,
  context: GeometryContext, packed: ReturnType<typeof packDrawing>): Float64Array {
  const { registers } = program
  const state = new Float64Array(HEADER + registers.length)
  state[0] = context.pitch ?? 0
  state[1] = +!!context.butt?.head
  state[2] = +!!context.butt?.tail
  state.set(registers, HEADER)
  for (const binding of program.bindings) {
    const value = params[binding.key]
    const at = HEADER + binding.slot
    if (value === undefined) continue
    if (binding.turns) state.set(flexStations(value as number[][], binding.turns).turns, at)
    else if (binding.options) state[at] = binding.options.indexOf(value)
    else if (binding.opacity) state[at] = splitHexAlpha(String(value)).alpha
    else if (typeof value === 'boolean') state[at] = +value
    else if (typeof value === 'number' && Number.isFinite(value)) state[at] = value
    else throw Error('Invalid drawing parameter ' + binding.key)
  }
  const grid = new Float64Array((context.deltas?.length ?? 0) * 3)
  let i = 0
  for (const point of context.deltas ?? []) {
    grid[i++] = point[0]
    grid[i++] = point[1]
    grid[i++] = point[2]
  }
  return use(k => k.drawBuild(state, packed.code, packed.commands, grid, packed.meshes))
}
