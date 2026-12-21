// Shared math, memory, table, clock and text imports for compiled PLC bodies.
import { portableMath } from '../core/motionTrig'
import { scanText } from './scanText'
import type { Link } from './scanWasmBase'

const MATH: Readonly<Record<string, (...x: number[]) => number>> = {
  LN: portableMath.log, LOG: portableMath.log10, EXP: portableMath.exp,
  SIN: portableMath.sin, COS: portableMath.cos, TAN: portableMath.tan,
  ASIN: portableMath.asin, ACOS: portableMath.acos, ATAN: portableMath.atan,
  EXPT: portableMath.pow,
}

export function environment(memory: WebAssembly.Memory, link: Link): Record<string, unknown> {
  const env: Record<string, unknown> = Object.create(MATH)
  env.mem = memory
  env.tbl = link.table
  env.clk = link.clock
  return Object.assign(env, scanText(memory))
}
