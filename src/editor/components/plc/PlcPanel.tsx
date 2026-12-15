// The PLC panel: the window, the text editor, the status lines, the organizer column, attach and run (StEditor.tsx).
// App mounts "the PLC panel" through this one name. The engine reads IEC 61131-3 only; a program in a dialect this
// build does not have is shown read-only with the refusal (core/dialect.ts).

import { lazy, Suspense, type ComponentProps } from 'react'

const StEditor = lazy(() => import('./StEditor').then(m => ({ default: m.StEditor })))

export function PlcPanel(props: ComponentProps<typeof StEditor>) {
  return <Suspense fallback={null}><StEditor {...props} /></Suspense>
}
