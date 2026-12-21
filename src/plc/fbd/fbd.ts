// Function Block Diagram (FBD) model types.
// Parsing, resolution and XML generation live in Rust (engine/plc-compiler and engine/plc-exchange).

import type { BinOp, SourcePos } from '../types'

/** All ranges are offsets in the program text, with the end just past the last character. */
export interface FbdPin {
  name: string
  text: string
  start: number
  end: number
  inout?: true
}

export interface FbdBlock {
  kind: 'assign' | 'call'
  name: string
  instance?: string
  inputs: FbdPin[]
  outputs: FbdPin[]
  start: number
  end: number
  text: string
  comment?: string
}

export interface FbdSection {
  pos: SourcePos
  start: number
  end: number
  declEnd: number
  pou: string
  whole: true
  st: string
  blocks: FbdBlock[]
}

export const FBD_OPERATORS: Readonly<Record<BinOp, string>> = {
  '+': 'ADD', '-': 'SUB', '*': 'MUL', '/': 'DIV', MOD: 'MOD',
  '=': 'EQ', '<>': 'NE', '<': 'LT', '>': 'GT', '<=': 'LE', '>=': 'GE',
  AND: 'AND', OR: 'OR', XOR: 'XOR',
}
