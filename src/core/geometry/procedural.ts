import type { GeometryContext, MeshPart, ParamValue } from '../parts/partApi'
import { buildDrawing, packDrawing } from './drawKernel'
import { MeshReader } from './meshKernel'

type Mesh = Omit<MeshPart, 'desc' | 'instances'> & { instanced?: boolean; omitEmpty?: boolean }

/** A parameter and the register that holds it. A register holds a number, so the
 *  host sends the position of an enum value in `options`, the `opacity` of a color,
 *  and for a flex path the `turns` at its hinges in as many registers. */
interface Binding {
  key: string
  slot: number
  options?: ParamValue[]
  opacity?: boolean
  turns?: number
}

export interface DrawProgram {
  registers: number[]
  bindings: Binding[]
  code: number[]
  /** Records of a kind, an argument count and the registers of the arguments. */
  commands: number[]
  meshes: Mesh[]
}

/** For its error messages a drawing can have the line of each instruction, then of each mesh. */
export function prepareDrawing(program: DrawProgram, lines?: readonly number[]) {
  const packed = packDrawing(program)
  return (params: Readonly<Record<string, ParamValue>>, context?: GeometryContext) =>
    drawProcedural(program, params, context, packed, lines)
}

/** Rust returns one mesh record per declaration, including omitted meshes. */
export function drawProcedural(program: DrawProgram, params: Readonly<Record<string, ParamValue>>,
  context: GeometryContext = {}, packed = packDrawing(program), lines?: readonly number[]): MeshPart[] {
  const reader = new MeshReader(buildDrawing(program, params, context, packed), lines)
  const result: MeshPart[] = []
  for (const { instanced, omitEmpty, ...options } of program.meshes) {
    const { desc, instances } = reader.read()
    if (omitEmpty && !desc.positions.length) continue
    const part: MeshPart = { ...options, desc }
    if (instanced) part.instances = instances
    result.push(part)
  }
  return result
}
