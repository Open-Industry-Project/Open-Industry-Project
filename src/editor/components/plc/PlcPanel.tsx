// The PLC panel: the window, the text editor, the status lines, the organizer column, attach and run (StEditor.tsx).
// App mounts "the PLC panel" through this one name. The engine reads IEC 61131-3 only; a program in a dialect this
// build does not have is shown read-only with the refusal (core/dialect.ts).

import { lazy, Suspense, type ComponentProps } from 'react'
import { prepareProgramCompiler } from '../../program/compiledProgram'

// A new project has no program to trigger warmup before the first edit.
const StEditor = lazy(() => Promise.all([import('./StEditor'), prepareProgramCompiler()]).then(([m]) => ({ default: m.StEditor })))

export function PlcPanel(props: ComponentProps<typeof StEditor>) {
  return <Suspense fallback={null}><StEditor {...props} /></Suspense>
}
