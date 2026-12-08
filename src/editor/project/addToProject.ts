// The way in to adding a tutorial or a test to the open project (components/AddToProjectDialog.tsx). A command asks
// here and the host that owns the dialog hears it (components/AddToProjectHost.tsx), so a menu, the palette and a
// panel's button all open the same one. Nothing else is in this module: the dialog and what it reads are fetched
// when one is asked for.

/** what the dialog adds: one of the two things a project holds that are written as text */
export type AddKind = 'tutorial' | 'test'

const listeners = new Set<(kind: AddKind) => void>()

export function requestAddToProject(kind: AddKind): void {
  for (const cb of listeners) cb(kind)
}

export function onAddToProjectRequest(cb: (kind: AddKind) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
