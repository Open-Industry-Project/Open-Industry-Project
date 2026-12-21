/** An error's message with its place in the program, from a compiler error or the fault a PLC worker reported. */
export function faultText(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const { pos, fault } = error as { pos?: Place; fault?: Place }
  const { line, col } = pos ?? fault ?? {}
  return error.message + (line !== undefined && col !== undefined ? ` (line ${line}, column ${col})` : '')
}

interface Place { line?: number; col?: number }
