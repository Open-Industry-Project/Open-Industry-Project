import { controllerCompiler } from '../plc/controllerCompiler'
import type { Predicate } from '../core/flow/conditions'

export function breakpointExpression(source: string): Predicate | undefined {
  if (source.length > 512) return undefined
  return controllerCompiler()?.queryJson<Predicate | null>(15, source, {}) ?? undefined
}
