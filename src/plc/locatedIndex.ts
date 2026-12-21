// Which variable a program declares at each I/O address, read straight off its tokens: for a tag field that
// holds an address (`%IX100.0`), the Inspector shows the program's name for that point beside it, the way a
// PLC's I/O view shows a channel's symbol.

import { controllerCompiler } from './controllerCompiler'

/** canonical address -> the variable declared AT it. Empty when the source does not lex. */
export function locatedVariables(source: string): Map<string, string> {
  if (!source.includes('%')) return new Map()
  return controllerCompiler()?.located(source) ?? new Map()
}
