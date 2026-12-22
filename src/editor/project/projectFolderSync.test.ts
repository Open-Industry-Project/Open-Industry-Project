// The desktop's two-way project folder (projectFolderSync.ts), driven against an in-memory stand-in for
// the desktop shell. The fake does what the native shell does (a fingerprint, reads,
// guarded writes) over a Map. So every rule the engine relies on (a write goes through only if the file
// still holds what was last read) is the real rule, not a mock that agrees with whatever it is asked.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  detachProjectFolder,
  flushFolderBeforeClose,
  flushFolderSyncNow,
  POLL_MS,
  overwriteBrokenFolderChanges,
  overwriteHeldFolderChanges,
  resetFolderSyncForTests,
  resolveFolderConflict,
  restoreFolderSync,
  saveIntoFolder,
  partSourceInFolder,
  saveToFolderNow,
  syncFolderAndReport,
  syncFolderNow,
} from './projectFolderSync'
import type { FolderRecord, FolderRecordPatch, OipProjectApi } from '../desktop/desktopProjectApi'
import { hashText } from '../../core/project/folderSync'
import { hashContents } from '../../core/hash'
import type { FolderWriteOp, FolderWriteResult } from '../../core/project/folderSync'
import { AGENT_GUIDE, PROJECT_MANIFEST, folderFilesToProject, projectToFolderFiles } from '../../core/project/projectFolder'
import { PROJECT_VERSION } from '../../core/project/project'
import type { ProjectJSON } from '../../core/project/project'
import { SCENE_VERSION } from '../../core/types'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'
import { EMPTY_OIP_PART } from '../../core/parts/oipSource'
import { getPackage, onPackagesChanged, unregisterPackage } from '../../core/parts/partRegistry'
import { validatePartPackage } from '../../core/parts/partValidate'
import type { PartPackage } from '../../core/parts/partPackage'
import type { PartInstance } from '../../core/types'
import { buildPackage, manifestOfPackage } from '../../sim/buildPackage'
import initContacts from '../../sim/contactModule'
import { SimulationEngine } from '../../sim/engine'
import { EditorStore } from '../store/store'
import { setJointPlcControl, type AuthoringDeps } from '../controller/partAuthoring'
import { CURRENT_DOC_KEY } from './documentStore'
import { startWriteBack } from './sharedProject'

function fakeStorage(): Storage {
  const m = new Map<string, string>()
  return {
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size
    },
  } as Storage
}

const ROOT = 'C:\\Projects\\Line'
const DOC = 'doc-test'

/** The shell, in memory: one folder per root, a registry, and a log of every write that was applied. */
function fakeShell() {
  const disks = new Map<string, Map<string, { text: string | Uint8Array; rev: number }>>()
  const registry = new Map<string, FolderRecord>()
  const written: string[] = []
  let rev = 0
  let made = 0
  const disk = (root: string): Map<string, { text: string | Uint8Array; rev: number }> => {
    if (!disks.has(root)) disks.set(root, new Map())
    return disks.get(root)!
  }
  const apply = (root: string, ops: FolderWriteOp[]): FolderWriteResult => {
    const moved: string[] = []
    for (const op of ops) {
      const d = disk(root)
      const current = d.get(op.path)
      if (op.expect !== '*' && (current === undefined ? null : hashContents(current.text)) !== op.expect) {
        moved.push(op.path)
        continue
      }
      if (op.contents === undefined) d.delete(op.path)
      else d.set(op.path, { text: op.contents, rev: ++rev })
      written.push(op.path)
    }
    return { moved, failed: [], error: null }
  }
  const byPath = (root: string): FolderRecord | undefined => [...registry.values()].find((r) => r.path === root)
  const api: OipProjectApi = {
    pickOpenFolder: async () => null,
    pickSaveFolder: async () => null,
    readAt: async (root) =>
      disks.has(root)
        ? { root, files: [...disk(root)].map(([path, f]) => ({ path, contents: f.text })), docId: byPath(root)?.docId ?? null }
        : { root, files: [], docId: null, error: `ENOENT: ${root}` },
    signature: async (root) =>
      disks.has(root)
        ? { signature: [...disk(root)].filter(([p]) => p !== AGENT_GUIDE).map(([p, f]) => `${p}:${f.rev}`).sort().join('\n') }
        : { error: `ENOENT: ${root}` },
    write: async (root, ops) => apply(root, ops),
    writeSync: (root, ops) => apply(root, ops),
    createFolder: async (name) => {
      const root = `C:\\Documents\\Open Industry Project\\${name}${made++ ? ` (${made})` : ''}`
      disk(root)
      return { root }
    },
    attach: () => {},
    reveal: async () => '',
    recall: async (docId) => registry.get(docId) ?? null,
    folders: async () => [...registry.values()].filter((r) => r.path),
    remember: async (docId, patch: FolderRecordPatch) => void api.rememberSync!(docId, patch),
    rememberSync: (docId, patch: FolderRecordPatch) => {
      const { touch: _touch, ...rest } = patch
      registry.set(docId, { ...(registry.get(docId) ?? { docId }), ...rest, docId })
      return true
    },
    detach: async (docId) => void registry.set(docId, { docId, detached: true }),
    forget: async (docId) => void registry.delete(docId),
    takePendingOpen: async () => null,
    onOpenPath: () => () => {},
  }
  return {
    api,
    registry,
    written,
    /** what an agent or an editor does: write a file directly */
    put: (root: string, path: string, text: string) => void disk(root).set(path, { text, rev: ++rev }),
    remove: (root: string, path: string) => void disk(root).delete(path),
    text: (root: string, path: string) => {
      const t = disk(root).get(path)?.text
      return typeof t === 'string' ? t : undefined
    },
    paths: (root: string) => [...disk(root).keys()].sort(),
    seed: (root: string, files: readonly { path: string; contents: string | Uint8Array }[]) => {
      for (const f of files) disk(root).set(f.path, { text: f.contents, rev: ++rev })
    },
  }
}

const RUN = 'VAR_OUTPUT\n  Run : BOOL;\nEND_VAR\n'
const group = (id: string): PartInstance => ({ id, type: 'group', position: [0, 0.2, 0], rotationY: 0, params: {} }) as PartInstance
const lineProject = (): ProjectJSON => ({
  version: PROJECT_VERSION,
  name: 'Line',
  scene: { version: SCENE_VERSION, parts: [] },
  stProgram: RUN,
})

let shell: ReturnType<typeof fakeShell>

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  vi.stubGlobal('localStorage', fakeStorage())
  localStorage.setItem(CURRENT_DOC_KEY, DOC)
  shell = fakeShell()
  vi.stubGlobal('window', { oipProject: shell.api })
})

afterEach(() => {
  resetFolderSyncForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** A project that lives in ROOT, opened fresh from it (the registry row a folder open leaves behind). */
async function openedFromFolder(project = lineProject()) {
  shell.seed(ROOT, projectToFolderFiles(project))
  shell.registry.set(DOC, { docId: DOC, path: ROOT, baseline: null })
  const store = new EditorStore()
  store.loadProject(project)
  const guard = { leaveForSceneSwap: vi.fn() }
  await restoreFolderSync(store, guard)
  shell.written.length = 0
  return { store, guard }
}

describe('opening a folder', () => {
  it('agrees with the folder and writes nothing', async () => {
    const { store } = await openedFromFolder()
    await syncFolderNow()
    expect(shell.written).toEqual([])
    expect(store.getState().folderPath).toBe(ROOT)
    expect(store.getState().linkedFolder).toBe('Line')
    expect(shell.registry.get(DOC)!.baseline).not.toBeNull()
  })

  // A folder in the one-file layout must not be agreed with as it stands: a later program edit would write only the
  // per-POU files, which its manifest does not name, and the next open would read the stale program.st.
  it('lays out a folder whose program is one program.st (formats 4-6) in plc/, and a later edit survives reopening', async () => {
    const program = `FUNCTION_BLOCK Latch\nVAR_INPUT\n  S : BOOL;\nEND_VAR\nEND_FUNCTION_BLOCK\n\n${RUN}`
    const project = { ...lineProject(), stProgram: program }
    const legacy = projectToFolderFiles(project).map((f) => {
      if (f.path === 'plc/program.st') return { path: 'program.st', contents: f.contents }
      if (f.path !== PROJECT_MANIFEST) return f
      const { program: _listed, ...manifest } = JSON.parse(f.contents as string) as Record<string, unknown>
      return { path: f.path, contents: JSON.stringify({ ...manifest, version: 6, stProgram: 'program.st' }, null, 2) + '\n' }
    })
    shell.seed(ROOT, legacy)
    shell.registry.set(DOC, { docId: DOC, path: ROOT, baseline: null })
    const sceneBefore = shell.text(ROOT, 'scene.json')
    const store = new EditorStore()
    store.loadProject(project)
    await restoreFolderSync(store, null)
    await syncFolderNow()
    expect(shell.paths(ROOT)).not.toContain('program.st')
    expect(JSON.parse(shell.text(ROOT, PROJECT_MANIFEST)!)).toMatchObject({ version: PROJECT_VERSION, program: ['plc/Latch.st', 'plc/program.st'] })
    expect(shell.text(ROOT, 'plc/program.st')).toBe(RUN)
    expect(shell.text(ROOT, 'scene.json')).toBe(sceneBefore)

    store.setStProgram(program.replace('S : BOOL', 'Set : BOOL'))
    await syncFolderNow()
    const reopened = folderFilesToProject((await shell.api.readAt(ROOT))!.files)
    expect(reopened.ok && reopened.project.stProgram).toContain('Set : BOOL')
  })

  // An agent's JSON is not the app's JSON. Opening its folder must not reformat every file it wrote.
  it('leaves files alone that the app would only have formatted differently', async () => {
    const files = projectToFolderFiles(lineProject()).map((f) =>
      f.path === PROJECT_MANIFEST ? { ...f, contents: JSON.stringify(JSON.parse(f.contents as string), null, 4) } : f,
    )
    shell.seed(ROOT, files)
    shell.registry.set(DOC, { docId: DOC, path: ROOT, baseline: null })
    const store = new EditorStore()
    store.loadProject(lineProject())
    await restoreFolderSync(store, null)
    await syncFolderNow()
    expect(shell.written).toEqual([])
  })
})

describe('an edit made in the app', () => {
  it('is written to the folder, and only the files it touched', async () => {
    const { store } = await openedFromFolder()
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-here')] })
    await syncFolderNow()
    expect(shell.written.filter((p) => p !== AGENT_GUIDE)).toEqual(['scene.json'])
    expect(shell.text(ROOT, 'scene.json')).toContain('made-here')
    expect(shell.written).toContain(AGENT_GUIDE) // the guide follows any real write
  })

  it('waits for edits to pause before writing', async () => {
    const { store } = await openedFromFolder()
    store.commit('Add group', { ...store.getState().scene, parts: [group('a')] })
    await vi.advanceTimersByTimeAsync(300)
    expect(shell.written).toEqual([])
    await vi.advanceTimersByTimeAsync(700)
    expect(shell.text(ROOT, 'scene.json')).toContain('"a"')
  })

  it('goes out synchronously as the window closes', async () => {
    const { store } = await openedFromFolder()
    store.commit('Add group', { ...store.getState().scene, parts: [group('last-second')] })
    flushFolderSyncNow()
    expect(shell.text(ROOT, 'scene.json')).toContain('last-second')
    expect(shell.registry.get(DOC)!.baseline!.mine['scene.json']).toBe(hashText(shell.text(ROOT, 'scene.json')!))
  })

  it('waits for asynchronous folder writes before the native window closes', async () => {
    const { store } = await openedFromFolder()
    delete shell.api.writeSync
    store.commitProgram('Edit', { source: RUN.replace('Run', 'LastEdit') })
    await flushFolderBeforeClose()
    expect(shell.text(ROOT, 'plc/program.st')).toContain('LastEdit')
    store.commitProgram('Edit', { source: RUN.replace('Run', 'Mine') })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Theirs'))
    await expect(flushFolderBeforeClose()).rejects.toThrow()
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Theirs')
    expect(shell.registry.get(DOC)!.unwritten).toBe(true)
  })
})

describe('an edit made in the folder', () => {
  it('is loaded, and not written back', async () => {
    const { store } = await openedFromFolder()
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    await syncFolderNow()
    expect(store.getState().stProgram).toContain('Ready')
    expect(shell.written).toEqual([])
  })

  it('keeps the scene on screen - undo, selection and all - when only the name changed', async () => {
    const { store, guard } = await openedFromFolder()
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-here')] })
    store.selectMany(['made-here'])
    await syncFolderNow()
    const manifest = JSON.parse(shell.text(ROOT, PROJECT_MANIFEST)!) as { name: string }
    shell.put(ROOT, PROJECT_MANIFEST, JSON.stringify({ ...manifest, name: 'Renamed outside' }, null, 2) + '\n')
    await syncFolderNow()
    expect(store.getState().projectName).toBe('Renamed outside')
    expect(store.getState().scene.parts.map((p) => p.id)).toEqual(['made-here'])
    expect(store.canUndo).toBe(true)
    expect(store.getState().selectedIds).toEqual(['made-here'])
    expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
  })

  it('is reported to an agent that asks for a round: which files loaded, and that the load stopped the run', async () => {
    const { store, guard } = await openedFromFolder()
    guard.leaveForSceneSwap.mockImplementation(() => store.setRunning(false))
    store.setRunning(true)
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    expect(await syncFolderAndReport()).toEqual({ loaded: ['plc/program.st'], stoppedRun: true })
    expect(await syncFolderAndReport()).toEqual({ loaded: [], stoppedRun: false })
  })

  it("names a library part's part.js, which it never loads, to the agent tools", async () => {
    const pkg = {
      format: PACKAGE_FORMAT,
      id: 'user.pusher',
      name: 'Pusher',
      params: {},
      behavior: 'definePart({ step() {} })',
      geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0.5, 0] }], joints: [] },
    } as unknown as PartPackage
    // the library drops a definition that does not validate, and a project keeps only the ones its placed parts use
    expect(validatePartPackage(pkg)).toEqual([])
    const placed = { id: 'p1', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} } as PartInstance
    await openedFromFolder({ ...lineProject(), scene: { version: SCENE_VERSION, parts: [placed] }, packages: [pkg] })
    expect(partSourceInFolder('user.pusher')).toBeNull()
    shell.put(ROOT, 'parts/user.pusher/part.js', 'definePart({ manifest: {} })\n')
    await syncFolderNow()
    expect(partSourceInFolder('user.pusher')).toEqual({ root: ROOT, path: 'parts/user.pusher/part.js', text: 'definePart({ manifest: {} })\n' })
    expect(partSourceInFolder('user.other')).toBeNull()
  })

  it('carries both directions in one round when they touch different files', async () => {
    const { store } = await openedFromFolder()
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-here')] })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    await syncFolderNow()
    expect(shell.text(ROOT, 'scene.json')).toContain('made-here')
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Ready')
    expect(store.getState().stProgram).toContain('Ready')
    expect(store.getState().scene.parts.map((p) => p.id)).toEqual(['made-here'])
  })

  it('holds everything while the folder does not load, and catches up once it does', async () => {
    const { store } = await openedFromFolder()
    const manifest = shell.text(ROOT, PROJECT_MANIFEST)!
    shell.put(ROOT, PROJECT_MANIFEST, '{ "half-written": ')
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-here')] })
    await syncFolderNow()
    expect(store.getState().folderError).toMatch(/project\.json/)
    expect(shell.written).toEqual([])
    shell.put(ROOT, PROJECT_MANIFEST, manifest)
    await syncFolderNow()
    expect(store.getState().folderError).toBeNull()
    expect(shell.text(ROOT, 'scene.json')).toContain('made-here')
  })

  it("overwrites folder changes that do not load with the app's version, and carries on", async () => {
    const { store } = await openedFromFolder()
    const manifest = shell.text(ROOT, PROJECT_MANIFEST)!
    shell.put(ROOT, PROJECT_MANIFEST, '{ "half-written": ')
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-here')] })
    await syncFolderNow()
    expect(store.getState().folderErrorKind).toBe('broken')
    await overwriteBrokenFolderChanges(() => true)
    expect(store.getState().folderError).toBeNull()
    expect(store.getState().folderErrorKind).toBeNull()
    expect(JSON.parse(shell.text(ROOT, PROJECT_MANIFEST)!)).toMatchObject({ ...JSON.parse(manifest), version: expect.any(Number) }) // the app's rendering of it
    expect(shell.text(ROOT, 'scene.json')).toContain('made-here')
  })

  it('shows the conflict, not the earlier error, when an edit meets a folder that does not load', async () => {
    const { store } = await openedFromFolder()
    shell.put(ROOT, PROJECT_MANIFEST, '{ "half-written": ')
    await syncFolderNow()
    expect(store.getState().folderErrorKind).toBe('broken')
    store.renameProject('Renamed')
    await syncFolderNow()
    expect(store.getState().folderConflict).toEqual([PROJECT_MANIFEST])
    expect(store.getState().folderError).toBeNull()
  })

  it('overwriting a folder that does not load leaves a file changed on both sides for the conflict to ask about', async () => {
    const { store } = await openedFromFolder()
    shell.put(ROOT, PROJECT_MANIFEST, '{ "half-written": ')
    await syncFolderNow()
    store.commitProgram('Edit', { source: RUN.replace('Run', 'Mine') })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Theirs'))
    await overwriteBrokenFolderChanges(() => true)
    expect(store.getState().folderConflict).toEqual(['plc/program.st'])
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Theirs')
  })

  it('says again that the folder does not load, once a conflict beside it is settled', async () => {
    for (const side of ['mine', 'disk'] as const) {
      const { store } = await openedFromFolder()
      shell.put(ROOT, PROJECT_MANIFEST, '{ "half-written": ')
      shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Theirs'))
      await syncFolderNow()
      expect(store.getState().folderErrorKind).toBe('broken')
      store.commitProgram('Edit', { source: RUN.replace('Run', 'Mine') })
      await syncFolderNow()
      expect(store.getState().folderConflict).toEqual(['plc/program.st'])
      await resolveFolderConflict(side)
      expect(store.getState().folderConflict).toBeNull()
      expect(store.getState().folderErrorKind).toBe('broken')
    }
  })

  it('writes no file as the window closes while the folder does not load, and marks the edit unwritten', async () => {
    const { store } = await openedFromFolder()
    shell.put(ROOT, PROJECT_MANIFEST, '{ "half-written": ')
    await syncFolderNow()
    store.commit('Add group', { ...store.getState().scene, parts: [group('last-second')] })
    flushFolderSyncNow()
    expect(shell.written).toEqual([])
    expect(shell.registry.get(DOC)?.unwritten).toBe(true)
  })

  // The poll reads the folder once a second and an edit is written 800 ms after it is made. A poll that finds the
  // conflict first clears the pending-edit mark without recording the edit, and the write round records it later.
  it('marks an edit unwritten as the window closes after a poll found its conflict and before its write round', async () => {
    const { store } = await openedFromFolder()
    await syncFolderNow()
    await vi.advanceTimersByTimeAsync(950) // the next poll is 50 ms away
    store.commitProgram('Edit', { source: RUN.replace('Run', 'Mine') })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Theirs'))
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getState().folderConflict).toEqual(['plc/program.st'])
    flushFolderSyncNow()
    expect(shell.registry.get(DOC)?.unwritten).toBe(true)
  })

  it('remembers that a stuck sync holds edits the folder does not have, until they are settled', async () => {
    const { store } = await openedFromFolder()
    shell.put(ROOT, PROJECT_MANIFEST, '{ "half-written": ')
    await syncFolderNow()
    expect(shell.registry.get(DOC)?.unwritten).toBe(false)
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-here')] })
    await syncFolderNow()
    expect(shell.registry.get(DOC)?.unwritten).toBe(true)
    await overwriteBrokenFolderChanges(() => true)
    expect(shell.registry.get(DOC)?.unwritten).toBe(false)
  })

  // The folder became an older multi-scene project under the app (a `git checkout` of an old commit, say). Taking only
  // the scene that was active would make the next write delete the others' files, so the round holds instead.
  it('holds, loading and writing nothing, when the folder turns into a multi-scene project', async () => {
    const { store, guard } = await openedFromFolder()
    shell.put(ROOT, 'scenes/line.scene.json', JSON.stringify({ version: SCENE_VERSION, parts: [group('old-line')] }))
    shell.put(ROOT, 'scenes/pack.scene.json', JSON.stringify({ version: SCENE_VERSION, parts: [group('old-pack')] }))
    shell.put(
      ROOT,
      PROJECT_MANIFEST,
      JSON.stringify({
        version: 3,
        name: 'Line',
        activeScene: 0,
        scenes: [
          { id: 'line', name: 'Line', scene: 'scenes/line.scene.json' },
          { id: 'pack', name: 'Pack', scene: 'scenes/pack.scene.json' },
        ],
      }),
    )
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-here')] })
    await syncFolderNow()
    expect(store.getState().folderError).toMatch(/holds 2 scenes/)
    expect(store.getState().folderErrorKind).toBe('splitOff')
    expect(shell.written).toEqual([])
    expect(store.getState().scene.parts.map((p) => p.id)).toEqual(['made-here']) // nothing loaded over it
    expect(store.getState().projectName).toBe('Line')
    expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
    // and it stays held while the folder stays that way
    await syncFolderNow()
    expect(shell.written).toEqual([])
    expect(shell.paths(ROOT)).toContain('scenes/pack.scene.json')
  })
})

describe('live edits to part scripts', () => {
  const first = 'user.live-first'
  const other = 'user.live-other'
  const path = (id: string) => `parts/${id}/behavior.js`
  const original = 'definePart({ step() {} })'
  const changed = "definePart({ step(ctx) { ctx.report('passes', 1) } })"
  const part = (id: string): PartPackage => ({
    id, format: PACKAGE_FORMAT, name: id, params: {}, behavior: original,
    geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0.5, 0] }], joints: [] },
  })

  async function running(placed = part(first)) {
    const project = { ...lineProject(), packages: [placed, part(other)] }
    project.scene.parts = [{ type: 'part', id: 'placed', packageId: first, params: {}, position: [0, 0, 0], rotationY: 0 }]
    const { store, guard } = await openedFromFolder(project)
    guard.leaveForSceneSwap.mockImplementation(() => store.setRunning(false))
    store.setRunning(true)
    return { store, guard }
  }

  afterEach(() => {
    unregisterPackage(first)
    unregisterPackage(other)
  })

  async function watched(placed = part(first)) {
    const disconnect = vi.fn()
    const watch = vi.fn((_root: string, _notify: () => void) => disconnect)
    shell.api.watchScripts = watch
    const opened = await running(placed)
    expect(watch).toHaveBeenCalledExactlyOnceWith(ROOT, expect.any(Function))
    const reads = vi.fn(shell.api.readAt)
    shell.api.readAt = reads
    return { ...opened, reads, notify: watch.mock.calls[0]![1], disconnect }
  }

  it('writes exactly one behavior file when a blank part takes PLC controls and gives them up', async () => {
    const manifest = manifestOfPackage(part(first))
    if (manifest.geometry.kind !== 'rig') throw Error('Expected a rig')
    manifest.geometry.joints = [{ name: 'lift', link: 'body', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 1 }]
    const blank = buildPackage(manifest, EMPTY_OIP_PART)
    const { store } = await running(blank)
    store.setRunning(false)
    const ec = { store } as AuthoringDeps
    const script = `parts/${first}/behavior.oips`
    expect(shell.text(ROOT, script)).toBe(EMPTY_OIP_PART)
    expect(setJointPlcControl(ec, first, 'lift', { mode: 'twoPositions', time: 1 })).toBe(true)
    await syncFolderNow()
    expect(shell.paths(ROOT)).not.toContain(path(first))
    expect(shell.text(ROOT, script)).toContain('positionDrive { joint: "lift"')
    expect(setJointPlcControl(ec, first, 'lift', null)).toBe(true)
    await syncFolderNow()
    expect(shell.paths(ROOT)).not.toContain(path(first))
    expect(shell.text(ROOT, script)).toBe(EMPTY_OIP_PART)
    expect(store.getState().folderError).toBeNull()
  })

  it('reads a burst of script saves once before the next poll', async () => {
    const { reads, notify, store } = await watched()
    shell.put(ROOT, path(first), 'definePart({')
    notify()
    await vi.advanceTimersByTimeAsync(10)
    shell.put(ROOT, path(first), changed)
    notify()
    notify()
    expect(reads).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100)
    expect(reads).toHaveBeenCalledOnce()
    expect(getPackage(first)?.behavior).toBe(changed)
    expect(store.getState().running).toBe(true)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(reads).toHaveBeenCalledOnce()
    expect(shell.written).toEqual([])
  })

  it('holds a bad OIP edit and accepts a correction with the same size and timestamp', async () => {
    shell.api.signature = async () => ({ signature: 'unchanged' })
    const source = 'oip Cycle { output count: dint = "Cycles"; write count = 1; }'
    const { store, guard, notify } = await watched(buildPackage(manifestOfPackage(part(first)), source))
    const script = `parts/${first}/behavior.oips`
    shell.put(ROOT, script, source.replace('1', 'x'))
    notify()
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getState().folderErrorKind).toBe('broken')
    expect(getPackage(first)?.behavior).toBe(source)
    const repaired = source.replace('1', '2')
    shell.put(ROOT, script, repaired)
    notify()
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getState().folderError).toBeNull()
    expect(getPackage(first)?.behavior).toBe(repaired)
    expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
    expect(shell.written).toEqual([])
  })

  it('reloads generated shapes in place and keeps the last good rig after a broken save', async () => {
    const source = 'oip Base { geometry { box "plate" (1, 0.2, 1) parent "body" color (1, 0, 0); } }'
    const { store, guard, notify } = await watched(buildPackage(manifestOfPackage(part(first)), source))
    const save = async (text: string) => {
      shell.put(ROOT, `parts/${first}/behavior.oips`, text)
      notify()
      await vi.advanceTimersByTimeAsync(100)
    }
    const painted = source.replace('1, 0, 0', '0, 1, 0')
    await save(painted)
    expect(getPackage(first)?.geometry).toMatchObject({ links: [{ name: 'body' }, { name: 'plate', color: [0, 1, 0] }] })
    await save(painted.replace('"body"', '"missing"'))
    expect(store.getState().folderErrorKind).toBe('broken')
    expect(getPackage(first)?.behavior).toBe(painted)
    await save(painted.replace('0.2', '0.3'))
    expect(getPackage(first)?.geometry).toMatchObject({ links: [{ name: 'body' }, { shape: { size: [1, 0.3, 1] } }] })
    expect(store.getState().folderError).toBeNull()
    expect(store.getState().running).toBe(true)
    expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
    expect(shell.written).toEqual([])
  })

  it('reads again when a save arrives after the current read captured its files', async () => {
    shell.api.signature = async () => ({ signature: 'unchanged' })
    const readAt = shell.api.readAt
    const { reads, notify } = await watched()
    let release!: () => void
    const delay = new Promise<void>(resolve => { release = resolve })
    reads.mockImplementationOnce(async root => {
      const snapshot = await readAt(root)
      await delay
      return snapshot
    })
    shell.put(ROOT, path(first), changed)
    notify()
    await vi.advanceTimersByTimeAsync(100)
    expect(reads).toHaveBeenCalledOnce()
    const latest = changed.replace('1', '2')
    shell.put(ROOT, path(first), latest)
    notify()
    await vi.advanceTimersByTimeAsync(100)
    expect(reads).toHaveBeenCalledOnce()
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toHaveBeenCalledTimes(2)
    expect(getPackage(first)?.behavior).toBe(latest)
    expect(shell.written).toEqual([])
  })

  it('retries a failed script read on the next poll even with an unchanged fingerprint', async () => {
    shell.api.signature = async () => ({ signature: 'unchanged' })
    const { store, reads, notify } = await watched()
    reads.mockResolvedValueOnce({ root: ROOT, docId: DOC, files: [], error: 'busy' })
    shell.put(ROOT, path(first), changed)
    notify()
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getState().folderErrorKind).toBe('retry')
    expect(getPackage(first)?.behavior).toBe(original)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(store.getState().folderError).toBeNull()
    expect(getPackage(first)?.behavior).toBe(changed)
  })

  it('disconnects on unlink and ignores pending and late notifications', async () => {
    const { store, reads, notify, disconnect } = await watched()
    shell.put(ROOT, path(first), changed)
    notify()
    detachProjectFolder(store)
    expect(disconnect).toHaveBeenCalledOnce()
    const timers = vi.getTimerCount()
    notify()
    expect(vi.getTimerCount()).toBe(timers)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(reads).not.toHaveBeenCalled()
    expect(getPackage(first)?.behavior).toBe(original)
  })

  it.each(['absent', 'refused'])('keeps polling when the watch is %s', async mode => {
    if (mode === 'refused') shell.api.watchScripts = () => { throw Error('unavailable') }
    const { store } = await running()
    shell.put(ROOT, path(first), changed)
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(getPackage(first)?.behavior).toBe(changed)
    expect(store.getState().running).toBe(true)
  })

  it('keeps the running OIP counter on a bad edit and carries its value into the repair', async () => {
    const script = `parts/${first}/behavior.oips`
    const source = 'oip Cycle { output count: dint = "Cycles"; state n: number = 0;\n next n = n + 1; write count = n; }\n'
    const pkg = buildPackage(manifestOfPackage(part(first)), source)
    const { store, guard } = await running(pkg)
    const scene = store.getState().scene
    const run = new SimulationEngine(await initContacts(), scene)
    const off = onPackagesChanged((id, next) => {
      if (id === first && next) run.input({ type: 'reloadPackage', pkg: { id, behavior: next.behavior, sdk: next.sdk } })
    })
    const tick = () => {
      run.step()
      return run.world.behaviorTagWrites().Cycles
    }
    try {
      expect(tick()).toBe(1)
      shell.put(ROOT, `parts/${first}/part.js`, 'definePart({})')
      await syncFolderNow()
      expect(partSourceInFolder(first)).toBeNull()
      shell.put(ROOT, script, source.replace('n + 1', 'n + missing'))
      await syncFolderNow()
      expect(store.getState().folderError).toContain(script)
      expect(store.getState().folderError).toContain('line 2:')
      expect(tick()).toBe(2)
      shell.put(ROOT, script, changed)
      await syncFolderNow()
      expect(store.getState().folderErrorKind).toBe('broken')
      expect(tick()).toBe(3)
      const repair = source.replace('n + 1', 'n + 5')
      shell.put(ROOT, script, repair)
      shell.put(ROOT, path(first), original)
      await syncFolderNow()
      expect(store.getState().folderError).toContain('both')
      expect(getPackage(first)?.behavior).toBe(source)
      expect(tick()).toBe(4)
      shell.remove(ROOT, path(first))
      expect(await syncFolderAndReport()).toEqual({ loaded: [script], stoppedRun: false })
      expect(tick()).toBe(9)
      expect(store.getState().folderError).toBeNull()
      expect(store.getState().running).toBe(true)
      expect(store.getState().scene).toBe(scene)
      expect(getPackage(first)?.behavior).toBe(repair)
      expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
      await syncFolderNow()
      expect(shell.written).toEqual([])
    } finally {
      off()
      run.dispose()
    }
  })

  it('replaces only the edited behavior, preserving a running scene and unrelated undo history', async () => {
    const { store, guard } = await running()
    store.commit('Add group', { ...store.getState().scene, parts: [...store.getState().scene.parts, group('mine')] })
    store.commitPackage('Earlier script', { ...part(first), behavior: original + '\n// earlier' })
    store.selectMany(['placed'])
    await syncFolderNow()
    shell.written.length = 0
    const scene = store.getState().scene
    const otherCopy = store.getState().userPackages.find(pkg => pkg.id === other)
    const prior = getPackage(first)
    const replace = vi.fn()
    const off = onPackagesChanged(replace)
    try {
      shell.put(ROOT, path(first), changed)
      expect(await syncFolderAndReport()).toEqual({ loaded: [path(first)], stoppedRun: false })
      expect(replace).toHaveBeenCalledExactlyOnceWith(first, getPackage(first), prior)
      expect(store.getState().scene).toBe(scene)
      expect(store.getState().running).toBe(true)
      expect(store.getState().selectedIds).toEqual(['placed'])
      expect(store.getState().userPackages.find(pkg => pkg.id === other)).toBe(otherCopy)
      expect(store.snapshotProject().packages?.find(pkg => pkg.id === first)?.behavior).toBe(changed)
      expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
      await syncFolderNow()
      expect(shell.written).toEqual([])
      store.undo()
      expect(store.getState().scene.parts.map(p => p.id)).toEqual(['placed'])
      expect(getPackage(first)?.behavior).toBe(changed)
    } finally {
      off()
    }
  })

  it('holds a broken batch without registering even the valid script, then takes the repair live', async () => {
    const { store, guard } = await running()
    shell.put(ROOT, path(first), changed)
    shell.put(ROOT, path(other), 'definePart({')
    await syncFolderNow()
    expect(store.getState().folderErrorKind).toBe('broken')
    expect(getPackage(first)?.behavior).toBe(original)
    expect(getPackage(other)?.behavior).toBe(original)
    shell.put(ROOT, path(other), changed)
    await syncFolderNow()
    expect(store.getState().folderError).toBeNull()
    expect(getPackage(first)?.behavior).toBe(changed)
    expect(getPackage(other)?.behavior).toBe(changed)
    expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
  })

  it('uses the normal scene swap when the script changes the parameter schema', async () => {
    const { guard } = await running()
    shell.put(ROOT, path(first), "definePart({ params: { length: { type: 'number', default: 2 } }, step() {} })")
    expect(await syncFolderAndReport()).toEqual({ loaded: [path(first)], stoppedRun: true })
    expect(guard.leaveForSceneSwap).toHaveBeenCalledOnce()
    expect(getPackage(first)?.params.length?.default).toBe(2)
  })

  it('asks before dropping a second script during recovery', async () => {
    const { store } = await running()
    const duplicate = `parts/${first}/behavior.oips`
    shell.put(ROOT, duplicate, 'oip New { output n: dint = "N"; write n = 1; }')
    await syncFolderNow()
    expect(store.getState().folderErrorKind).toBe('broken')
    const decline = vi.fn(() => false)
    await overwriteBrokenFolderChanges(decline)
    expect(decline).toHaveBeenCalledWith([{ path: duplicate, deleted: true }])
    expect(shell.written).toEqual([])
    await overwriteBrokenFolderChanges(() => true)
    expect(store.getState().folderError).toBeNull()
    expect(shell.paths(ROOT)).not.toContain(duplicate)
    expect(shell.text(ROOT, path(first))).toBe(original)
    expect(store.getState().running).toBe(true)
  })

  it('replaces only the old project script when saving into a folder with a different script language', async () => {
    const { store } = await running()
    const target = 'D:\\Target'
    const prior = `parts/${first}/behavior.oips`
    const outside = `parts/${first}/draft.oips`
    const script = 'oip Cycle { output n: dint = "N"; write n = 1; }'
    shell.put(target, prior, script)
    shell.put(target, outside, script)
    expect(await saveIntoFolder(store, null, target, { replace: true })).toContain(prior)
    expect(shell.written).toEqual([])
    shell.seed(target, projectToFolderFiles({ ...lineProject(), packages: [{ ...part(first), behavior: script }] }))
    expect(await saveIntoFolder(store, null, target, { replace: true })).toBeNull()
    expect(shell.paths(target)).not.toContain(prior)
    expect(shell.text(target, outside)).toBe(script)
    expect(shell.text(target, path(first))).toBe(original)
    expect(store.getState().folderError).toBeNull()
  })

  it('accepts an external script alongside a pending scene write and keeps conflicts guarded', async () => {
    const { store, guard } = await running()
    store.commit('Add group', { ...store.getState().scene, parts: [...store.getState().scene.parts, group('pending')] })
    shell.put(ROOT, path(first), '\ufeff' + changed)
    await syncFolderNow()
    expect(shell.text(ROOT, 'scene.json')).toContain('pending')
    expect(getPackage(first)?.behavior).toBe(changed)
    store.commitPackage('Here', { ...part(first), behavior: original + '\n// here' })
    shell.put(ROOT, path(first), original + '\n// outside')
    await syncFolderNow()
    expect(store.getState().folderConflict).toEqual([path(first)])
    expect(getPackage(first)?.behavior).toContain('// here')
    expect(guard.leaveForSceneSwap).not.toHaveBeenCalled()
  })
})

describe("a shared project's folder", () => {
  // the tab is in the room of a project of this browser's own (project/sharedProject.ts)
  const share = (store: EditorStore, room = 'e-room') => {
    localStorage.setItem('oip-web/shared-projects', JSON.stringify([{ docId: DOC, room, project: 'Line', server: null }]))
    vi.stubGlobal('location', { href: `http://app.test/app/?room=${room}` })
    store.setCollabMode(true)
  }

  it('follows the room: an edit made there reaches the folder, under the project name', async () => {
    const { store } = await openedFromFolder()
    share(store)
    startWriteBack(store, { docId: DOC, room: 'e-room', project: 'Line', server: null })
    store.commit('Add group', { ...store.getState().scene, parts: [group('made-in-the-room')] })
    await vi.advanceTimersByTimeAsync(1100) // the write-back trails an edit by a second
    await syncFolderNow()
    expect(shell.text(ROOT, 'scene.json')).toContain('made-in-the-room')
    expect(shell.text(ROOT, PROJECT_MANIFEST)).toContain('"Line"')
  })

  it('waits on a change made to the folder while shared, loading and writing nothing, and takes it once sharing stops', async () => {
    const { store } = await openedFromFolder()
    share(store)
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    store.commit('Add group', { ...store.getState().scene, parts: [group('meanwhile')] })
    await syncFolderNow()
    expect(store.getState().stProgram).not.toContain('Ready')
    expect(shell.written).toEqual([])
    expect(store.getState().folderHeldWhileShared).toEqual(['plc/program.st'])
    expect(store.getState().folderError).toBeNull()
    store.setCollabMode(false) // Stop sharing: the project is the user's alone again
    await syncFolderNow()
    expect(store.getState().stProgram).toContain('Ready')
    expect(store.getState().folderHeldWhileShared).toBeNull()
  })

  it('writes no file as the window closes while it holds a change', async () => {
    const { store } = await openedFromFolder()
    share(store)
    startWriteBack(store, { docId: DOC, room: 'e-room', project: 'Line', server: null })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    await syncFolderNow()
    store.commit('Add group', { ...store.getState().scene, parts: [group('last-second')] })
    await vi.advanceTimersByTimeAsync(1050) // the write-back has run; the folder's write has not
    flushFolderSyncNow()
    expect(shell.written).toEqual([])
    expect(shell.registry.get(DOC)?.unwritten).toBe(true)
  })

  it('asks with every file an overwrite would lose, as the folder is now, and a no changes nothing', async () => {
    const { store } = await openedFromFolder()
    share(store)
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    shell.put(ROOT, 'notes.txt', 'only here')
    await syncFolderNow()
    shell.put(ROOT, PROJECT_MANIFEST, '{ "newer than the banner": 1 }')
    const ask = vi.fn(() => false)
    await overwriteHeldFolderChanges(ask)
    expect(ask).toHaveBeenCalledWith([
      { path: 'plc/program.st', deleted: false },
      { path: PROJECT_MANIFEST, deleted: false },
    ])
    expect(shell.written).toEqual([])
    await syncFolderNow()
    expect(store.getState().folderHeldWhileShared).toEqual(['notes.txt', 'plc/program.st', PROJECT_MANIFEST])
  })

  it('does not overwrite a file that changes after the question', async () => {
    const { store } = await openedFromFolder()
    share(store)
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    await syncFolderNow()
    await overwriteHeldFolderChanges(() => {
      shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Newest'))
      return true
    })
    await syncFolderNow()
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Newest')
    expect(store.getState().folderHeldWhileShared).toEqual(['plc/program.st'])
  })

  it('says which file an overwrite would delete: one the app deleted and the folder changed', async () => {
    const { store } = await openedFromFolder()
    share(store)
    store.commitProgram('Move', { source: 'PROGRAM Other\nEND_PROGRAM\n' }) // its file is plc/Other.st now
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    await syncFolderNow()
    const ask = vi.fn(() => false)
    await overwriteHeldFolderChanges(ask)
    expect(ask).toHaveBeenCalledWith([{ path: 'plc/program.st', deleted: true }])
  })

  it('clears an earlier folder error when it holds a change, so the choice is not hidden behind it', async () => {
    const { store } = await openedFromFolder()
    share(store)
    const signature = shell.api.signature
    shell.api.signature = async () => ({ error: 'ENOENT' })
    await syncFolderNow()
    expect(store.getState().folderErrorKind).toBe('retry')
    shell.api.signature = signature
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    await syncFolderNow()
    expect(store.getState().folderHeldWhileShared).toEqual(['plc/program.st'])
    expect(store.getState().folderError).toBeNull()
  })

  it("overwrites the folder's held change with the shared project, and follows the room again", async () => {
    const { store } = await openedFromFolder()
    share(store)
    startWriteBack(store, { docId: DOC, room: 'e-room', project: 'Line', server: null })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Ready'))
    shell.put(ROOT, 'notes.txt', 'mine, not the project') // a file the project does not have stays
    await syncFolderNow()
    expect(store.getState().folderHeldWhileShared).toEqual(['notes.txt', 'plc/program.st'])
    await overwriteHeldFolderChanges(() => true)
    expect(store.getState().folderHeldWhileShared).toBeNull()
    expect(shell.text(ROOT, 'plc/program.st')).not.toContain('Ready')
    expect(store.getState().stProgram).not.toContain('Ready')
    expect(shell.text(ROOT, 'notes.txt')).toBe('mine, not the project')
    // the room's next edit reaches the folder again
    store.commit('Add group', { ...store.getState().scene, parts: [group('after-overwrite')] })
    await vi.advanceTimersByTimeAsync(1100)
    await syncFolderNow()
    expect(shell.text(ROOT, 'scene.json')).toContain('after-overwrite')
    expect(store.getState().folderHeldWhileShared).toBeNull()
  })

  it("writes nothing for someone else's room", async () => {
    const { store } = await openedFromFolder()
    vi.stubGlobal('location', { href: 'http://app.test/app/?room=e-theirs' })
    store.setCollabMode(true)
    store.commit('Add group', { ...store.getState().scene, parts: [group('not-mine')] })
    await syncFolderNow()
    expect(shell.text(ROOT, 'scene.json')).not.toContain('not-mine')
  })
})

describe('the same file changed in both places', () => {
  const clash = async () => {
    const opened = await openedFromFolder()
    opened.store.commitProgram('Edit', { source: RUN.replace('Run', 'Mine') })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Theirs'))
    await syncFolderNow()
    return opened
  }

  it('is a conflict: nothing is written or loaded until the user picks', async () => {
    const { store } = await clash()
    expect(store.getState().folderConflict).toEqual(['plc/program.st'])
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Theirs')
    expect(store.getState().stProgram).toContain('Mine')
  })

  it('"keep my version" writes it', async () => {
    const { store } = await clash()
    await resolveFolderConflict('mine')
    expect(store.getState().folderConflict).toBeNull()
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Mine')
  })

  it('"use folder version" loads it', async () => {
    const { store } = await clash()
    await resolveFolderConflict('disk')
    expect(store.getState().folderConflict).toBeNull()
    expect(store.getState().stProgram).toContain('Theirs')
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Theirs')
  })

  // The window the guard closes: the engine read the folder, then the agent wrote the same file before
  // the engine's write arrived. The write must be refused, not overwrite the agent's.
  it('never overwrites a file someone wrote after the app last read it', async () => {
    const { store } = await openedFromFolder()
    const write = shell.api.write
    shell.api.write = async (root, ops) => {
      shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Agent'))
      shell.api.write = write
      return write(root, ops)
    }
    store.commitProgram('Edit', { source: RUN.replace('Run', 'Mine') })
    await syncFolderNow()
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Agent')
    await syncFolderNow()
    expect(store.getState().folderConflict).toEqual(['plc/program.st'])
  })
})

// The shelf opens a folder project's stored copy when its folder cannot be read. That copy can lag the
// folder by a few seconds of edits, so it must never be written over the folder: the folder wins, whole,
// as soon as it is readable.
describe('a stand-in opened because the folder could not be read', () => {
  const standIn = async (disk: ProjectJSON, stale: ProjectJSON) => {
    shell.seed(ROOT, projectToFolderFiles(disk))
    shell.registry.set(DOC, { docId: DOC, path: ROOT, baseline: null, trustDisk: true })
    const store = new EditorStore()
    store.loadProject(stale)
    await restoreFolderSync(store, null)
    return { store }
  }

  it('loads the folder whole, and writes none of the older copy back', async () => {
    const newer = lineProject()
    newer.stProgram = RUN.replace('Run', 'Newer')
    const { store } = await standIn(newer, lineProject())
    expect(store.getState().stProgram).toContain('Newer')
    expect(shell.written).toEqual([])
    expect(shell.registry.get(DOC)!.trustDisk).toBe(false)
  })

  it('holds while the folder still does not load, then takes it', async () => {
    const newer = lineProject()
    newer.stProgram = RUN.replace('Run', 'Newer')
    const files = projectToFolderFiles(newer)
    const manifest = files.find((f) => f.path === PROJECT_MANIFEST)!.contents as string
    shell.seed(ROOT, files.map((f) => (f.path === PROJECT_MANIFEST ? { ...f, contents: '{ broken' } : f)))
    shell.registry.set(DOC, { docId: DOC, path: ROOT, baseline: null, trustDisk: true })
    const store = new EditorStore()
    store.loadProject(lineProject())
    await restoreFolderSync(store, null)
    expect(store.getState().folderError).toMatch(/project\.json/)
    expect(shell.written).toEqual([])
    shell.put(ROOT, PROJECT_MANIFEST, manifest)
    await syncFolderNow()
    expect(store.getState().stProgram).toContain('Newer')
    expect(shell.written).toEqual([])
  })
})

describe('a project with no folder yet', () => {
  const appOnly = async (row?: FolderRecord) => {
    if (row) shell.registry.set(DOC, row)
    const store = new EditorStore()
    store.loadProject(lineProject())
    await restoreFolderSync(store, null)
    return store
  }

  it('gets one on its first real edit, and says where', async () => {
    const store = await appOnly()
    store.commit('Add group', { ...store.getState().scene, parts: [group('first')] })
    await vi.waitFor(() => expect(store.getState().folderPath).not.toBeNull())
    const root = store.getState().folderPath!
    expect(root).toMatch(/Open Industry Project\\Line$/)
    expect(shell.text(root, 'scene.json')).toContain('first')
    expect(shell.registry.get(DOC)!.path).toBe(root)
    expect(store.getState().saveNotice?.message).toContain(root)
  })

  it('does not get one for the saves the app makes on its own', async () => {
    const store = await appOnly()
    store.persistProject()
    await vi.advanceTimersByTimeAsync(2000)
    expect(store.getState().folderPath).toBeNull()
  })

  it('does not get one after the user unlinked it on purpose', async () => {
    const store = await appOnly({ docId: DOC, detached: true })
    store.commit('Add group', { ...store.getState().scene, parts: [group('first')] })
    await vi.advanceTimersByTimeAsync(2000)
    expect(store.getState().folderPath).toBeNull()
  })
})

describe('saving into a folder and unlinking', () => {
  it('Save to Folder writes everything and keeps it in step from then on', async () => {
    const store = new EditorStore()
    store.loadProject(lineProject())
    const target = 'D:\\Elsewhere'
    shell.put(target, PROJECT_MANIFEST, '{"old":true}')
    expect(await saveIntoFolder(store, null, target, { replace: true })).toBeNull()
    expect(JSON.parse(shell.text(target, PROJECT_MANIFEST)!).name).toBe('Line')
    shell.written.length = 0
    store.commit('Add group', { ...store.getState().scene, parts: [group('later')] })
    await syncFolderNow()
    expect(shell.text(target, 'scene.json')).toContain('later')
  })

  it('Unlink stops syncing and is remembered', async () => {
    const { store } = await openedFromFolder()
    detachProjectFolder(store)
    expect(store.getState().folderPath).toBeNull()
    await vi.waitFor(() => expect(shell.registry.get(DOC)?.detached).toBe(true))
    store.commit('Add group', { ...store.getState().scene, parts: [group('after')] })
    await vi.advanceTimersByTimeAsync(2000)
    expect(shell.written).toEqual([])
  })

  it('says so, and stops looking, when the folder is gone', async () => {
    const { store } = await openedFromFolder()
    const signature = shell.api.signature
    shell.api.signature = async () => ({ error: 'ENOENT: no such directory' })
    await syncFolderNow()
    expect(store.getState().folderError).toMatch(/Lost access/)
    expect(store.getState().folderErrorKind).toBe('retry')
    shell.api.signature = signature // the drive is back: Try again picks the folder up
    await syncFolderNow()
    expect(store.getState().folderError).toBeNull()
  })
})

// Ctrl+S on the desktop (file.save, via editor/project/saveProject.ts). The folder is already written as you work, so Save means
// the folder has everything at this moment. It must only say "saved" when that is true.
describe('saving on purpose', () => {
  it('writes what is pending at once, without waiting for the edits to pause', async () => {
    const { store } = await openedFromFolder()
    store.commit('Add group', { ...store.getState().scene, parts: [group('pressed-save')] })
    expect(await saveToFolderNow(store)).toBe('saved')
    expect(shell.text(ROOT, 'scene.json')).toContain('pressed-save')
  })

  it('reports a conflict rather than claiming it saved', async () => {
    const { store } = await openedFromFolder()
    store.commitProgram('Edit', { source: RUN.replace('Run', 'Mine') })
    shell.put(ROOT, 'plc/program.st', RUN.replace('Run', 'Theirs'))
    expect(await saveToFolderNow(store)).toBe('conflict')
    expect(shell.text(ROOT, 'plc/program.st')).toContain('Theirs')
  })

  it('reports a folder that is gone rather than claiming it saved', async () => {
    const { store } = await openedFromFolder()
    shell.api.signature = async () => ({ error: 'ENOENT' })
    expect(await saveToFolderNow(store)).toBe('failed')
  })

  it('gives a project with no folder its default one, without asking', async () => {
    const store = new EditorStore()
    store.loadProject(lineProject())
    await restoreFolderSync(store, null)
    expect(await saveToFolderNow(store)).toBe('created')
    expect(store.getState().folderPath).toMatch(/Open Industry Project\\Line$/)
  })

  it('asks where for a project the user unlinked on purpose', async () => {
    shell.registry.set(DOC, { docId: DOC, detached: true })
    const store = new EditorStore()
    store.loadProject(lineProject())
    await restoreFolderSync(store, null)
    expect(await saveToFolderNow(store)).toBe('needsFolder')
    expect(store.getState().folderPath).toBeNull()
  })
})
