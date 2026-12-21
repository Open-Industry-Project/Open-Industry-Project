// Ladder Diagram (IEC 61131-3 LD) model types and built-in block pin descriptions.
// Parsing, validation, lowering and XML generation live in Rust (engine/plc-compiler and engine/plc-exchange).

import { isBuiltinFunc, standardInputs } from '../builtins'
import { AXIS_KERNEL_OUTPUTS, FB_INPUT_TYPES, FB_POSITIONAL, fbMemberType, forTypedCounters } from '../runtime'
import type { Expr, FbType, SourcePos } from '../types'
import { FB_TYPES } from '../types'

export type LdContactMode = 'open' | 'closed' | 'rising' | 'falling'
export type LdCoilMode = 'normal' | 'negated' | 'set' | 'reset' | 'rising' | 'falling'

export interface LdOperand {
  expr: Expr | null
  text: string
  start: number
  pos: SourcePos
}

export interface LdContact {
  kind: 'contact'
  mode: LdContactMode
  operand: LdOperand
  pos: SourcePos
  edge?: string
}

export interface LdCoil {
  kind: 'coil'
  mode: LdCoilMode
  operand: LdOperand
  pos: SourcePos
}

export interface LdPin {
  inout?: boolean
  name: string
  pos: SourcePos
  value: LdOperand | null
  out: boolean
}

export interface LdBox {
  kind: 'box'
  head: LdOperand
  func: boolean
  pins: LdPin[]
  pos: SourcePos
  resolved?: { type: string; input: string | null; output: string; inputs?: readonly string[]; outputs?: readonly string[] }
  result?: string
}

export interface LdBranch {
  kind: 'branch'
  paths: LdElement[][]
  pos: SourcePos
}

export type LdElement = LdContact | LdCoil | LdBox | LdBranch

export type LdExit = { kind: 'jump'; label: string; pos: SourcePos } | { kind: 'return'; pos: SourcePos }

export interface LdRung {
  elements: LdElement[]
  label?: { name: string; pos: SourcePos }
  exit?: LdExit
  comment?: string
  pos: SourcePos
  start: number
  end: number
}

export interface LdTemp {
  name: string
  type: 'BOOL' | 'DINT'
}

export interface LdSection {
  rungs: LdRung[]
  pos: SourcePos
  start: number
  end: number
  declEnd: number
  st: string
  temps: LdTemp[]
  pou: string
  whole: boolean
}

export interface LdBlockPin {
  inout?: boolean
  name: string
  bool: boolean
}

export interface LdBlockInfo {
  type: string
  kind: 'fb' | 'function'
  inputs: LdBlockPin[]
  outputs: LdBlockPin[]
  positional: boolean
  extensible: boolean
}

const BUILTIN_FB_OUTPUTS: Record<FbType, readonly string[]> = {
  ...forTypedCounters((kind) => (kind === 'CTUD' ? ['QU', 'QD', 'CV'] : ['Q', 'CV'])),
  AXIS_KERNEL: Object.keys(AXIS_KERNEL_OUTPUTS),
  TON: ['Q', 'ET'],
  TOF: ['Q', 'ET'],
  TP: ['Q', 'ET'],
  RTC: ['Q', 'CDT'],
  R_TRIG: ['Q'],
  F_TRIG: ['Q'],
  CTU: ['Q', 'CV'],
  CTD: ['Q', 'CV'],
  CTUD: ['QU', 'QD', 'CV'],
  SR: ['Q1'],
  RS: ['Q1'],
  MUTEX: ['OWNER', 'LOCK_COUNT'],
  SEMA: ['BUSY'],
}

/** A standard function block's pins, or null for a name that is not one. */
export function builtinFbInfo(type: string): LdBlockInfo | null {
  const t = type.toUpperCase() as FbType
  if (!(FB_TYPES as readonly string[]).includes(t)) return null
  return {
    type: t,
    kind: 'fb',
    inputs: FB_POSITIONAL[t].map((name) => ({ name, bool: FB_INPUT_TYPES[t][name] === 'BOOL' })),
    outputs: BUILTIN_FB_OUTPUTS[t].map((name) => ({ name, bool: fbMemberType(t, name) === 'BOOL' })),
    positional: false,
    extensible: false,
  }
}

const COMPARISON_FUNCTIONS = new Set(['GT', 'GE', 'EQ', 'LE', 'LT', 'NE'])

export const OPERATOR_FUNCTIONS: Readonly<Record<string, { inputs: readonly string[]; extensible: boolean; unary?: true }>> = {
  AND: { inputs: ['IN1', 'IN2'], extensible: true },
  OR: { inputs: ['IN1', 'IN2'], extensible: true },
  XOR: { inputs: ['IN1', 'IN2'], extensible: true },
  NOT: { inputs: ['IN'], extensible: false, unary: true },
  MOD: { inputs: ['IN1', 'IN2'], extensible: false },
}

/** A standard function's pins (every one-argument function takes `IN`), or null. */
export function builtinFunctionInfo(name: string): LdBlockInfo | null {
  const up = name.toUpperCase()
  const op = OPERATOR_FUNCTIONS[up]
  if (op) return { type: up, kind: 'function', inputs: op.inputs.map((n) => ({ name: n, bool: false })), outputs: [{ name: 'OUT', bool: false }], positional: true, extensible: op.extensible }
  if (!isBuiltinFunc(up)) return null
  const pins = standardInputs(up)
  return {
    type: up,
    kind: 'function',
    inputs: pins.inputs.map((n) => ({ name: n, bool: false })),
    outputs: [{ name: 'OUT', bool: COMPARISON_FUNCTIONS.has(up) || up.endsWith('_TO_BOOL') }],
    positional: true,
    extensible: pins.extensible === true,
  }
}

export function printExit(exit: { kind: 'jump'; label: string } | { kind: 'return' }): string {
  return exit.kind === 'jump' ? `>>${exit.label}` : 'RETURN'
}
