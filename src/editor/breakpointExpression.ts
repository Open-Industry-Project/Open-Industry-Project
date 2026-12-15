import { lex } from '../plc/lexer'
import { ExprParser } from '../plc/parserExpr'
import type { Expr } from '../plc/types'
import type { Predicate } from '../core/flow/conditions'

class Reader extends ExprParser {
  read() {
    const expr = this.expr()
    return this.peek().kind === 'eof' ? expr : undefined
  }
}

function path(expr: Expr): string | undefined {
  if (expr.node === 'var' && !expr.ref && !expr.qualifier) return expr.name
  if (expr.node === 'member') {
    const parent = path(expr.obj)
    if (parent) return parent + '.' + expr.field
  }
  if (expr.node === 'index') {
    const parent = path(expr.obj)
    const indices = expr.indices.map(i => i.node === 'num' && Number.isSafeInteger(i.value) ? i.value : undefined)
    if (parent && !indices.includes(undefined)) return parent + '[' + indices.join(',') + ']'
  }
}

// Only send read-only comparisons and boolean operations to the worker.
function lower(e: Expr): Predicate | undefined {
  const key = path(e)
  if (key) return { op: 'key', key }
  if (e.node === 'bool' || e.node === 'str' || (e.node === 'num' && !e.big && Number.isFinite(e.value))) {
    return { op: 'literal', value: e.value }
  }
  if (e.node === 'unary') {
    const arg = lower(e.expr)
    if (e.op === 'NOT' && arg) return { op: 'NOT', arg }
    if (arg?.op === 'literal' && typeof arg.value === 'number') return { op: 'literal', value: e.op === 'NEG' ? -arg.value : arg.value }
  }
  if (e.node === 'binary') {
    const { op } = e
    if (op === '+' || op === '-' || op === '*' || op === '/' || op === 'MOD') return
    const left = lower(e.left)
    const right = lower(e.right)
    if (left && right) return { op, left, right }
  }
}

export function breakpointExpression(source: string): Predicate | undefined {
  if (source.length > 512) return
  try {
    const expr = new Reader(lex(source)).read()
    const result = expr && lower(expr)
    if (result?.op !== 'literal') return result
  } catch {
    return
  }
}
