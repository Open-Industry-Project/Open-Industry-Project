// The Rust host supplies the same folder API as the desktop preload. Only folder I/O
// crosses this port. The shared editor handles the project format and sync.
import { base64ToBytes, bytesToBase64 } from '../../core/parts/partAssets'
import type { FolderWriteResult } from '../../core/project/folderSync'
import { flushFolderBeforeClose } from '../project/projectFolderSync'
import type { OipPartsApi, WorkspaceScan } from './desktopPartsBridge'
import type { OipShelfApi } from '../parts/partShelf'
import type { FolderRead, OipProjectApi, OpenedDocumentFile } from './desktopProjectApi'

type WireRead = Omit<FolderRead, 'files'> & { files: { path: string; contents: string | { base64: string } }[] }
type WireFile = { name: string; kind: 'project' | 'part'; bytes: string } | { error: string }
type Failure = { error: string }
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)

export function nativeFiles(token: string): { api: OipProjectApi; parts: OipPartsApi; shelf: OipShelfApi; flush: () => Promise<void> } {
  // Several saves can queue a baseline followed by an unwritten flag. Keep
  // their order on disk and drain both before the native window goes away.
  let pending = Promise.resolve()
  let registryError: string | null = null
  async function send<T>(action: string, args: object): Promise<T> {
    const response = await fetch('/__native/' + token + '/files', {
      method: 'POST', body: JSON.stringify({ action, ...args }),
    })
    if (!response.ok) throw new Error('Project folder request failed (' + response.status + ')')
    const value = await response.json() as T | Failure
    // A batch with one failed write still reports independent successes
    // and conflicts. Preserve that result for the merge.
    if (value && typeof value === 'object' && 'error' in value && typeof value.error === 'string'
      && !(action === 'write' && 'moved' in value && 'failed' in value)) {
      throw new Error(value.error)
    }
    return value as T
  }
  function request<T>(action: string, args: object = {}): Promise<T> {
    // A picker can stay up for minutes. Let the current project keep saving.
    if (action === 'pickOpen' || action === 'pickSave' || action === 'pickWorkspace' || action === 'shelfPickFolder') {
      return send<T>(action, args)
    }
    const result = pending.then(() => send<T>(action, args))
    pending = result.then(() => {}, (error: unknown) => {
      if (action === 'remember' || action === 'detach' || action === 'forget') registryError = reason(error)
    })
    return result
  }

  async function read(root?: string): Promise<FolderRead | null> {
    try {
      const value = await request<WireRead | null>(root === undefined ? 'pickOpen' : 'read', { root })
      if (!value) return null
      return { ...value, files: value.files.map(({ path, contents }) => {
        const decoded = typeof contents === 'string' ? contents : base64ToBytes(contents.base64)
        if (decoded === null) throw new Error('Invalid binary project file ' + path)
        return { path, contents: decoded }
      }) }
    } catch (error) {
      return { root: root ?? '', files: [], docId: null, error: reason(error) }
    }
  }

  async function takePendingFile(): Promise<OpenedDocumentFile | null> {
    const raw = await request<WireFile | null>('takePendingFile')
    if (!raw) return null
    if ('error' in raw) return raw
    const bytes = base64ToBytes(raw.bytes)
    if (bytes === null) return { error: `Invalid file data for "${raw.name}".` }
    return { name: raw.name, kind: raw.kind, bytes }
  }

  const api: OipProjectApi = {
    pickOpenFolder: () => read(),
    pickSaveFolder: () => request('pickSave'),
    readAt: read,
    signature: root => request<{ signature: string }>('signature', { root }).catch(error => ({ error: reason(error) })),
    write: async (root, ops) => {
      try {
        return await request<FolderWriteResult>('write', { root, ops: ops.map(op => op.contents instanceof Uint8Array
          ? { ...op, contents: { base64: bytesToBase64(op.contents) } }
          : op) })
      } catch (error) {
        return { moved: [], failed: ops.map(op => op.path), error: reason(error) }
      }
    },
    createFolder: (name, beside) => request<{ root: string }>('create', { name, beside }).catch(error => ({ error: reason(error) })),
    attach: root => { void request('attach', { root: root ?? '' }).catch(() => {}) },
    watchScripts(root, onChange) {
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined
      async function probe(): Promise<void> {
        try {
          if (await request<boolean>('changed', { root }) && !stopped) onChange()
        } catch {
          // Some volumes lack change notifications. The signature poll continues.
          return
        }
        if (!stopped) timer = setTimeout(() => void probe(), 250)
      }
      void probe()
      return () => {
        stopped = true
        clearTimeout(timer)
        void request('unwatch', { root })
      }
    },
    reveal: root => request('reveal', { root }).then(() => '', reason),
    recall: docId => request('recall', { docId }),
    folders: () => request('folders'),
    remember: (docId, patch) => request('remember', { docId, patch }),
    detach: docId => request('detach', { docId }),
    forget: docId => request('forget', { docId }),
    takePendingOpen: () => request<string | null>('takePendingOpen'),
    onOpenPath: cb => {
      const drain = () => {
        void request<string | null>('takePendingOpen').then(root => {
          if (!root) return
          cb(root)
          drain()
        }).catch(() => {})
      }
      window.addEventListener('oip-open-pending', drain)
      return () => window.removeEventListener('oip-open-pending', drain)
    },
    takePendingFile,
    onOpenFile: cb => {
      const drain = () => {
        void takePendingFile().then(file => {
          if (!file) return
          cb(file)
          drain()
        }).catch(() => {})
      }
      window.addEventListener('oip-open-pending', drain)
      drain()
      return () => window.removeEventListener('oip-open-pending', drain)
    },
  }
  const parts: OipPartsApi = {
    pickWorkspace: () => request<WorkspaceScan | null>('pickWorkspace'),
    openScript: dir => request<string>('openScript', { dir }).catch(reason),
    legacyParts: () => request<{ root: string; names: string[] }>('legacyParts'),
    revealPart: dir => request<string>('revealPart', { dir }).catch(reason),
  }

  const shelf: OipShelfApi = {
    list: () => request('shelfList'),
    signature: () => request<string>('shelfSignature'),
    write: (id, manifestJson, behaviorSource, thumbnail) =>
      request<string>('shelfWrite', { id, manifestJson, behaviorSource, thumbnail }).catch(reason),
    pickFolder: () => request('shelfPickFolder'),
    reveal: () => request<string>('shelfReveal').catch(reason),
  }

  return {
    api,
    parts,
    shelf,
    async flush() {
      await pending
      await flushFolderBeforeClose()
      await pending
      if (registryError !== null) throw new Error(registryError)
    },
  }
}

export function installNativeFiles(): void {
  const host = window.__oipNative
  if (!host || window.oipProject) return
  const { api, parts, shelf, flush } = nativeFiles(host.token)
  window.oipProject = api
  if (!window.oipParts) window.oipParts = parts
  if (!(globalThis as { oipShelf?: OipShelfApi }).oipShelf) {
    (globalThis as { oipShelf?: OipShelfApi }).oipShelf = shelf
  }
  host.flushProject = flush
}
