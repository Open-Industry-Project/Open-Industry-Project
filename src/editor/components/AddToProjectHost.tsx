import { lazy, Suspense, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { onAddToProjectRequest, type AddKind } from '../project/addToProject'
import type { EditorStore } from '../store/store'

const AddToProjectDialog = lazy(() => import('./AddToProjectDialog').then((m) => ({ default: m.AddToProjectDialog })))

/** Holds the dialog that adds a tutorial or a test to the project, open while one was asked for (addToProject.ts). */
export function AddToProjectHost({ store }: { store: EditorStore }): ReactElement | null {
  const [kind, setKind] = useState<AddKind | null>(null)
  useEffect(() => onAddToProjectRequest(setKind), [])
  if (kind === null) return null
  return (
    <Suspense fallback={null}>
      <AddToProjectDialog store={store} kind={kind} onClose={() => setKind(null)} />
    </Suspense>
  )
}
