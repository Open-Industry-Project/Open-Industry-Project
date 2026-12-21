import { defineMessages, t } from '../../core/i18n'
import type { ProjectJSON } from '../../core/project/project'
import { blankScene } from '../../core/scene/scene'
import { readNativeProject } from '../../sim/nativeProject'
import { prepareScriptCompiler, hasUncachedScripts } from '../../core/parts/oipBackend'
import type { EditorStore } from '../store/store'
import { adoptDocumentInPlace, clearEntryParams, currentDocumentId } from './documentStore'
import { workingCopyInLibrary, workingCopyRefusal } from './projectFile'
import { sharedProjectOf } from './sharedProject'

const M = defineMessages('nativeStartup', {
  failed: 'Could not import the project',
  library: 'The project library must be writable to import a new copy.',
  missing: 'The desktop app could not provide the project selected at launch.',
})

/** Import a copy once. A reload opens the new library row without touching the source. */
export async function openNativeProject(store: EditorStore, token: string, outgoing: ProjectJSON | null) {
  clearEntryParams()
  try {
    const blocked = workingCopyRefusal()
    if (blocked) throw new Error(blocked)
    if (!workingCopyInLibrary() || store.getState().readOnly) throw new Error(t(M.library))
    const response = await fetch(`/__native/${token}/project`, { method: 'POST', redirect: 'error' })
    if (!response.ok) throw new Error(t(M.missing))
    const raw = await response.json()
    if (Array.isArray(raw?.packages) && hasUncachedScripts(raw.packages)) await prepareScriptCompiler()
    const { project, splitOff } = readNativeProject(raw)
    const refused = await adoptDocumentInPlace(project, outgoing, () => store.loadProject(project))
    if (refused) throw new Error(refused)
    return splitOff
  } catch (e) {
    if (outgoing) store.loadProject(outgoing)
    else store.loadScene(blankScene(), { persist: false })
    // This boot bypassed the room of a previously shared document.
    if (sharedProjectOf(currentDocumentId())) store.setReadOnly(true)
    store.showSaveNotice(t(M.failed), e instanceof Error ? e.message : String(e), undefined, { stay: true })
    return undefined
  }
}
