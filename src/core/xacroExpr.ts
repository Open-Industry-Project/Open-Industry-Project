// Thin wrapper for xacro `${...}` expression evaluation in Rust (engine/model-import/src/xacro_expr.rs).

import { rustEvalXacroExpr } from './geometry/modelImportKernel'

export type XacroValue = number | string | boolean | null | XacroValue[] | XacroDict | XacroFn
export interface XacroDict {
  [key: string]: XacroValue
}
export type XacroFn = (...args: XacroValue[]) => XacroValue

export const isFn = (v: XacroValue): v is XacroFn => typeof v === 'function'

export class XacroExprError extends Error {}

export type XacroLookup = (name: string) => XacroValue | undefined

const KEYWORDS = new Set(['True', 'False', 'None', 'and', 'or', 'not', 'in', 'is', 'if', 'else'])

/** Evaluate `src` with its names read through `lookup`. Throws XacroExprError with the reason. */
export function evalXacroExpr(src: string, lookup: XacroLookup): XacroValue {
  const env: Record<string, unknown> = {}
  const re = /[A-Za-z_][A-Za-z0-9_]*/g
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const name = m[0]!
    if (KEYWORDS.has(name) || Object.prototype.hasOwnProperty.call(env, name)) continue
    const val = lookup(name)
    if (val !== undefined && typeof val !== 'function') env[name] = val
  }
  try {
    return rustEvalXacroExpr(src, env) as XacroValue
  } catch (e) {
    throw new XacroExprError((e as Error).message)
  }
}
