// Loading a compiled program from its two files (docs/controller-module.md), and taking it out again: the commands
// plc.loadModule and plc.removeModule (commands.ts). What a load has to say goes in the PLC panel's report, as an
// import's does (stFileTransfer.ts). Nothing of the module runs here: it is read, and Play runs it on its own worker.

import { defineMessages, t } from '../../core/i18n'
import { MAX_MODULE_FILE_BYTES, projectModule, validateProjectModule } from '../../core/project/projectModule'
import { moduleOf } from '../../plc/moduleManifest'
import { moduleKey } from '../../core/project/projectModule'
import type { EditorStore } from '../store/store'

const M = defineMessages('moduleFile', {
  loaded: 'Loaded {name}',
  loadedTasks: { one: '{count} task, {vars} variables', other: '{count} tasks, {vars} variables' },
  skipped: {
    one: '{count} variable is an array too large to show. The program uses it, and nothing here can read it.',
    other: '{count} variables are arrays too large to show. The program uses them, and nothing here can read them.',
  },
  textKept: 'The program text is kept, and does not run while the compiled program is here',
  reload: 'The line is still running what it ran before. Reload takes this in',
  refused: 'Could not load the compiled program',
  nothing: 'Nothing was loaded, so what the project runs is unchanged.',
  pickBoth: 'Pick both of its files together: the module (.wasm) and its manifest (.json).',
  pickedOther: 'One module (.wasm) and one manifest (.json) are wanted, and these were picked: {names}',
  tooLarge: '{name} is larger than {mb} MB',
  notJson: '{name} is not valid JSON',
  readOnly: 'This project is view-only here',
  unreadable: '{name} could not be read: {why}',
  checker: 'If you built it, `npm run check-module` says what it does not conform to.', // i18n-ok: the command is literal
})

/** The module and the manifest among the files picked, or null when they are not one of each. */
export function modulePair<F extends { name: string }>(files: readonly F[]): { wasm: F; manifest: F } | null {
  const wasm = files.filter((f) => /\.wasm$/i.test(f.name))
  const manifest = files.filter((f) => /\.json$/i.test(f.name))
  return files.length === 2 && wasm.length === 1 && manifest.length === 1 ? { wasm: wasm[0]!, manifest: manifest[0]! } : null
}

type PickedFile = Pick<File, 'name' | 'size' | 'arrayBuffer'>

/** Optional `window.oipModuleWatch`: a desktop host watches the files a compiled program was loaded from. */
export interface ModuleWatchApi {
  watch(wasm: File, manifest: File): void
  unwatch(): void
  onChange(cb: (pair: { wasm: Uint8Array<ArrayBuffer>; json: Uint8Array<ArrayBuffer> }) => void): () => void
}
const watchApi = (): ModuleWatchApi | null => (globalThis as { oipModuleWatch?: ModuleWatchApi }).oipModuleWatch ?? null
let stopWatching: () => void = () => {}

/**
 * Load the program again each time its two files are written, for as long as the project holds what they were last
 * loaded as. It does not run until Reload: a restart in the middle of a run is the person's to choose. Desktop only.
 */
function watchFiles(store: EditorStore, wasm: File, manifest: File): void {
  const api = watchApi()
  stopWatching()
  stopWatching = () => {}
  if (!api) return
  const keyNow = (): string | null => {
    const m = store.getState().plcModule
    return m && moduleKey(m)
  }
  let key = keyNow()
  const off = api.onChange(({ wasm: w, json }) => {
    // another program, another project, or none: these files are nothing of it
    if (key === null || keyNow() !== key) return stopWatching()
    const file = (name: string, b: Uint8Array<ArrayBuffer>): PickedFile => ({ name, size: b.length, arrayBuffer: () => Promise.resolve(b.slice().buffer) })
    loadModuleFiles(store, [file(wasm.name, w), file(manifest.name, json)]).then((ok) => {
      if (ok) key = keyNow()
    }).catch((e: unknown) => console.warn('[oip] loading the changed program failed', e))
  })
  stopWatching = () => {
    off()
    api.unwatch()
    stopWatching = () => {}
  }
  api.watch(wasm, manifest)
}

/** Load the files picked, and where the app can, watch them. */
export async function loadAndWatchModule(store: EditorStore, files: readonly File[]): Promise<boolean> {
  const pair = modulePair(files)
  const ok = await loadModuleFiles(store, files)
  if (ok && pair) watchFiles(store, pair.wasm, pair.manifest)
  return ok
}

/** Put the compiled program `files` hold in the project, as one undo step. Resolves true when it was. */
export async function loadModuleFiles(store: EditorStore, files: readonly PickedFile[]): Promise<boolean> {
  if (store.getState().readOnly || files.length === 0) return false
  const refuse = (detail: string, ...items: string[]): false => {
    store.showStFileReport({ headline: t(M.refused), detail, items: [...items, t(M.nothing)], tone: 'error', keepOnEdit: true })
    store.revealPanel('st')
    return false
  }
  const pair = modulePair(files)
  if (!pair) return refuse(t(M.pickedOther, { names: files.map((f) => f.name).join(', ') }), t(M.pickBoth))
  const read = async (f: PickedFile): Promise<Uint8Array<ArrayBuffer> | string> => {
    // (before it is read: a file picked by mistake can be any size)
    if (f.size > MAX_MODULE_FILE_BYTES) return t(M.tooLarge, { name: f.name, mb: MAX_MODULE_FILE_BYTES / 1048576 })
    try {
      return new Uint8Array(await f.arrayBuffer())
    } catch (e) {
      return t(M.unreadable, { name: f.name, why: e instanceof Error ? e.message : String(e) })
    }
  }
  const wasm = await read(pair.wasm)
  if (typeof wasm === 'string') return refuse(wasm)
  const json = await read(pair.manifest)
  if (typeof json === 'string') return refuse(json)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(json))
  } catch {
    return refuse(t(M.notJson, { name: pair.manifest.name }))
  }
  return loadModuleBytes(store, pair.wasm.name.replace(/\.wasm$/i, ''), wasm, parsed) === null
}

/**
 * Put a compiled program in the project, as one undo step, from its bytes and its parsed manifest: what the files
 * above are read into, and what a client of the live link sends (links/liveLink.ts). Answers why not, or null.
 */
export function loadModuleBytes(store: EditorStore, name: string, wasm: Uint8Array<ArrayBuffer>, parsed: unknown): string | null {
  const refuse = (detail: string, ...items: string[]): string => {
    store.showStFileReport({ headline: t(M.refused), detail, items: [...items, t(M.nothing)], tone: 'error', keepOnEdit: true })
    store.revealPanel('st')
    return detail
  }
  // (a link that went view-only while the files were read)
  if (store.getState().readOnly) return t(M.readOnly)
  const made = validateProjectModule(projectModule(name, wasm, parsed as Record<string, unknown>))
  if (!made.ok) return refuse(made.error, t(M.checker))
  const module = made.module!
  let manifest: ReturnType<typeof moduleOf>['manifest']
  try {
    manifest = moduleOf(module).manifest
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e), t(M.checker))
  }
  store.setPlcModule(module)
  const s = store.getState()
  store.showStFileReport({
    headline: t(M.loaded, { name: module.name }),
    // (an item is a thing to check, and the card counts them, so what is only said goes here)
    detail: [t(M.loadedTasks, { count: manifest.tasks.length, vars: manifest.vars.length }), ...(s.stProgram.trim() !== '' ? [t(M.textKept)] : []), ...(s.running ? [t(M.reload)] : [])].join('. '),
    items: manifest.skipped > 0 ? [t(M.skipped, { count: manifest.skipped })] : [],
    tone: manifest.skipped > 0 ? 'warn' : 'ok',
    keepOnEdit: true,
  })
  store.revealPanel('st')
  return null
}

/** Ask for the two files and load them. */
export function pickAndLoadModule(store: EditorStore): void {
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.accept = '.wasm,.json,application/wasm,application/json'
  input.addEventListener('change', () => {
    loadAndWatchModule(store, [...(input.files ?? [])]).catch((e: unknown) => console.warn('[oip] loading the compiled program failed', e))
  })
  input.click()
}
