import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_KEYMAP } from '../core/keymap'
import { PACKAGE_FORMAT, type PartPackage } from '../core/parts/partPackage'
import { withProbePackage } from '../core/parts/partRegistry'
import { createPart, createSdkPart } from '../core/scene/scene'
import { EditorStore } from './store/store'
import { acceleratorCommand, COMMANDS, commandEnabled, commandEnabledOn, getCommand, runCommand, runCommandOn, setCommandCtx } from './commands'
import type { CommandCtx } from './commands'
import { parkSplitOff, readParkedSplitOff } from './project/projectFile'
import { PROJECT_VERSION } from '../core/project/project'
import type { ProjectJSON } from '../core/project/project'
import { SCENE_VERSION } from '../core/types'

// file.exportSplitOff downloads each waiting project: the download is the browser's (a Blob and an <a>), so it is
// recorded here instead, and everything else in projectFile stays real
const downloaded: string[] = []
// Export Project's download, recorded the same way, with what it was told to leave out
const exportedWith: unknown[] = []
vi.mock('./project/projectFile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project/projectFile')>()),
  downloadProjectDocument: (p: { name: string }) => {
    downloaded.push(p.name)
    return Promise.resolve()
  },
  downloadProject: (_store: unknown, leaveOut?: unknown) => {
    exportedWith.push(leaveOut ?? {})
    return Promise.resolve()
  },
}))

const keymapIds = new Set(DEFAULT_KEYMAP.map((b) => b.id))

describe('command registry', () => {
  it('has unique ids', () => {
    const seen = new Set<string>()
    for (const cmd of COMMANDS) {
      expect(seen.has(cmd.id), `duplicate command id ${cmd.id}`).toBe(false)
      seen.add(cmd.id)
    }
  })

  it('only names chords that core/keymap.ts actually binds', () => {
    for (const cmd of COMMANDS) {
      if (cmd.keys) expect(keymapIds.has(cmd.keys), `${cmd.id} points at missing keymap action ${cmd.keys}`).toBe(true)
      if (cmd.webKeys) expect(keymapIds.has(cmd.webKeys), `${cmd.id} points at missing web keymap action ${cmd.webKeys}`).toBe(true)
    }
  })

  it('never claims a chord twice - `accelerator` and `keys` are mutually exclusive', () => {
    // Both would mean the keystroke fires the command twice.
    for (const cmd of COMMANDS) expect(!!(cmd.accelerator && cmd.keys), cmd.id).toBe(false)
  })

  it('gives each registered accelerator to exactly one command', () => {
    const owners = new Map<string, string>()
    for (const cmd of COMMANDS) {
      if (!cmd.accelerator) continue
      expect(owners.get(cmd.accelerator), `${cmd.accelerator} claimed by ${owners.get(cmd.accelerator)} and ${cmd.id}`).toBeUndefined()
      owners.set(cmd.accelerator, cmd.id)
    }
  })

  it('puts Ctrl+S on Save, bound by the app, and leaves Export Project without a chord', () => {
    const save = getCommand('file.save')
    expect(save?.keys).toBe('file.save')
    expect(save?.accelerator).toBeUndefined()
    expect(getCommand('file.exportProject')?.accelerator).toBeUndefined()
  })

  it('asks before omitting optional project data from an export', () => {
    const exp = getCommand('file.exportProject')!
    const project = (extra: Partial<ProjectJSON>): ProjectJSON => ({ version: PROJECT_VERSION, name: 'P', scene: { version: SCENE_VERSION, parts: [] }, ...extra })
    let asked = 0
    const run = (p: ProjectJSON) =>
      exp.run({ store: { snapshotProject: () => p }, ui: { openProjectExport: () => asked++ } } as unknown as CommandCtx)
    exportedWith.length = 0
    run(project({}))
    expect([asked, exportedWith]).toEqual([0, [{}]]) // nothing to choose: straight to the download, whole
    run(project({ tests: [{ name: 't', duration: 1, checks: [] }] as unknown as ProjectJSON['tests'] }))
    expect([asked, exportedWith.length]).toEqual([1, 1]) // something to choose: the dialog decides, not the command
  })

  it('blocks the tutorial in view-only mode', () => {
    const cmd = getCommand('help.tutorial')
    expect(cmd?.enabled?.({ state: { readOnly: true } } as never)).toBe(false)
    expect(cmd?.enabled?.({ state: { readOnly: false } } as never)).toBe(true)
  })
})

describe('accelerators', () => {
  // the native Windows app has no OS menu bar, so App.tsx looks accelerators up here
  it('finds the command an accelerator belongs to', () => {
    const press = (key: string, mods: { ctrlKey?: boolean; shiftKey?: boolean } = {}) =>
      acceleratorCommand({ key, code: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods })
    expect(press('n', { ctrlKey: true })).toBe('file.newProject')
    expect(press('o', { ctrlKey: true })).toBe('file.importProject')
    expect(press('F5')).toBe('sim.run')
    expect(press('F5', { shiftKey: true })).toBe('sim.stop')
    for (const other of [press('n'), press('N', { ctrlKey: true, shiftKey: true }), press('F4')]) expect(other).toBeUndefined()
  })
})

describe('project command permissions', () => {
  const ctx = (state: Record<string, boolean>): CommandCtx => ({ state }) as unknown as CommandCtx
  it('leaves the project while it runs, since leaving ends the run anyway, but not from a view-only link', () => {
    for (const id of ['file.openDemo', 'file.openProject']) {
      expect(getCommand(id)!.enabled!(ctx({ running: true })), id).toBe(true)
      expect(getCommand(id)!.enabled!(ctx({ readOnly: true })), id).toBe(false)
    }
    expect(getCommand('file.copyRoom')!.enabled!(ctx({ running: true, collab: true }))).toBe(true)
    // an edit is still not made under a run
    expect(getCommand('file.importIoList')!.enabled!(ctx({ running: true }))).toBe(false)
  })
})

describe('projects list', () => {
  const projects = getCommand('file.projects')!
  const ctx = (state: Record<string, boolean>): CommandCtx => ({ state }) as unknown as CommandCtx

  it('is offered except where the document is not the browser’s to swap', () => {
    expect(projects.enabled?.(ctx({ collab: false, readOnly: false }))).toBe(true)
    expect(projects.enabled?.(ctx({ running: true }))).toBe(true)
    // a shared project is left for the one opened, as any open project is
    expect(projects.enabled?.(ctx({ collab: true }))).toBe(true)
    expect(projects.enabled?.(ctx({ readOnly: true }))).toBe(false)
  })
})

describe('import project', () => {
  const importCmd = getCommand('file.importProject')!
  const ctx = (state: Record<string, boolean>): CommandCtx => ({ state }) as unknown as CommandCtx

  it('is offered where the document is the browser to swap, and never mid-run', () => {
    expect(importCmd.enabled?.(ctx({ running: false, collab: false, readOnly: false }))).toBe(true)
    // unlike the projects list, which is a list: this one reloads into another document, so a run must stop first
    expect(importCmd.enabled?.(ctx({ running: true }))).toBe(false)
    expect(importCmd.enabled?.(ctx({ collab: true }))).toBe(true)
    expect(importCmd.enabled?.(ctx({ readOnly: true }))).toBe(false)
  })
})

describe('rename project', () => {
  const rename = getCommand('file.renameProject')!
  // only the fields the rule reads
  const ctx = (state: Record<string, boolean>): CommandCtx => ({ state }) as unknown as CommandCtx

  // The project name is what the browser tab and the scene picker’s group header read, so this is the
  // only way to say which document you are in. Its two refusals mirror store.renameProject exactly: a
  // rename during the demo preview would fork the demo (persistProject stashes it), and in a room the
  // collab doc is the document, so the label would not survive a reload.
  it('is refused exactly where the name could not persist', () => {
    expect(rename.enabled?.(ctx({ readOnly: false, demoSession: false, collab: false }))).toBe(true)
    expect(rename.enabled?.(ctx({ readOnly: true }))).toBe(false)
    expect(rename.enabled?.(ctx({ demoSession: true }))).toBe(false)
    expect(rename.enabled?.(ctx({ collab: true }))).toBe(false)
  })
})

describe('reload PLC program', () => {
  const reload = getCommand('sim.reloadProgram')!
  // only what the rule reads: the controller answers both questions (editor/program/programReload.ts holds the rule itself)
  const ctxWith = (programOutOfDate: boolean, programReloadBlocker: string | null, reloads: string[] = []): CommandCtx =>
    ({ controller: { programOutOfDate, programReloadBlocker, reloadProgram: () => reloads.push('reload') } }) as unknown as CommandCtx

  // The PLC dock's one button renders this, lit when enabled, so enablement IS the "your edits are not running" cue:
  // it must not be lit for a program that is running as written, however the sim got there.
  it('is offered only when the running program is out of date', () => {
    expect(reload.enabled?.(ctxWith(true, null))).toBe(true)
    expect(reload.enabled?.(ctxWith(false, null))).toBe(false)
    expect(reload.enabled?.({ controller: null } as unknown as CommandCtx)).toBe(false)
  })

  it('reloads through the controller, and a disabled one is a no-op wherever it is invoked', () => {
    const reloads: string[] = []
    setCommandCtx(ctxWith(false, null, reloads))
    try {
      runCommand('sim.reloadProgram') // Ctrl/Cmd-Enter, a stale menu item: all the same door
      expect(reloads).toEqual([])
      setCommandCtx(ctxWith(true, null, reloads))
      runCommand('sim.reloadProgram')
      expect(reloads).toEqual(['reload'])
    } finally {
      setCommandCtx(null)
    }
  })

  it('has no chord of its own', () => {
    // Ctrl/Cmd-Enter belongs to the code editor (StCodeEditor)
    expect(reload.accelerator).toBeUndefined()
    expect(reload.keys).toBeUndefined()
  })
})

describe('Add Note', () => {
  const device: PartPackage = {
    id: 'test.note-host', name: 'Bed', format: PACKAGE_FORMAT, behavior: 'definePart({})', params: {},
    geometry: { kind: 'drawn', bounds: { length: 4, centerX: 2, width: 1, top: 0.5 } },
  }
  const install = (store: EditorStore) => setCommandCtx({ store, state: store.getState(), controller: null } as CommandCtx)
  afterEach(() => setCommandCtx(null))

  it('attaches to the requested part above its rotated centre in one undo step', () => {
    withProbePackage(device, (pkg) => {
      const bed = createSdkPart(pkg, 'bed', [3, 1, 5], Math.PI / 2)
      const other = createSdkPart(pkg, 'other', [0, 0, 0])
      const store = new EditorStore({ version: SCENE_VERSION, parts: [bed, other] })
      store.selectMany([bed.id, other.id])
      install(store)
      expect(commandEnabled('edit.addNote')).toBe(false)
      runCommandOn('edit.addNote', { partId: bed.id })
      const note = store.getState().scene.parts[2]!
      expect(note).toMatchObject({ type: 'annotation', parent: bed.id })
      expect(note.position[0]).toBeCloseTo(3)
      expect(note.position[1]).toBeCloseTo(2.7)
      expect(note.position[2]).toBeCloseTo(3)
      store.undo()
      expect(store.getState().scene.parts).toEqual([bed, other])
      expect(store.canUndo).toBe(false)
      store.redo()
      expect(store.getState().scene.parts[2]).toEqual(note)
    })
  })

  it('rejects invalid parents and run-owned cargo while preserving it on a live equipment edit', () => {
    const bed = createSdkPart(device, 'bed', [0, 0, 0])
    const cargo = createSdkPart(device, 'cargo', [1, 1, 1])
    const note = createPart('annotation', 'note_1', [0, 1, 0])
    const store = new EditorStore({ version: SCENE_VERSION, parts: [bed, cargo, note] })
    store.setLiveCargoHost({ pose: () => null, runScoped: () => {}, runScopedIds: () => new Set([cargo.id]) })
    store.setRunning(true)
    install(store)
    for (const partId of ['missing', cargo.id, note.id]) {
      expect(commandEnabledOn('edit.addNote', { partId })).toBe(false)
      runCommandOn('edit.addNote', { partId })
    }
    expect(store.getState().mode).toBe('idle')
    expect(store.canUndo).toBe(false)
    runCommandOn('edit.addNote', { partId: bed.id })
    expect(store.getState().scene.parts).toContain(cargo)
    expect(store.documentScene().parts).toEqual([bed, note, expect.objectContaining({ type: 'annotation', parent: bed.id })])
  })
})

// The part commands (part.*): one definition shared by the Scene dock row's icons and menu, the Inspector header and the
// catalog card, rather than a copy in each. They act on the part a surface names, else on the selection's.
describe('part commands', () => {
  const parts = [
    { id: 'robot', type: 'part', packageId: 'oip.six-axis-robot' },
    { id: 'belt', type: 'part', packageId: 'oip.belt-conveyor' },
    { id: 'bld', type: 'building' },
  ]
  const state = (s: Record<string, unknown>) => ({
    scene: { parts },
    selectedIds: [],
    selectedRigNode: null,
    focusedPartId: null,
    readOnly: false,
    ...s,
  })
  const calls: string[] = []
  const store = {
    enterPartFocus: (id: string) => calls.push(`focus ${id}`),
    exitPartFocus: () => calls.push('exit'),
    openBehaviorEditor: (pkg: string) => calls.push(`behavior ${pkg}`),
  }
  const install = (s: Record<string, unknown>): void => setCommandCtx({ store, controller: null, state: state(s) } as unknown as CommandCtx)

  it('act on the one selected custom part, and on nothing for a built-in type or a multi-selection', () => {
    try {
      install({ selectedIds: ['robot'] })
      expect(commandEnabled('part.openScene')).toBe(true)
      install({ selectedIds: ['bld'] })
      expect(commandEnabled('part.openScene')).toBe(false)
      expect(commandEnabled('part.editBehavior')).toBe(false)
      install({ selectedIds: ['robot', 'belt'] })
      expect(commandEnabled('part.editBehavior')).toBe(false)
    } finally {
      setCommandCtx(null)
    }
  })

  it('aim at the part a surface names, selected or not (a Scene dock row icon), and at a package (a catalog card)', () => {
    calls.length = 0
    try {
      install({ selectedIds: ['belt'] })
      runCommandOn('part.openScene', { partId: 'robot' })
      runCommandOn('part.editBehavior', { packageId: 'oip.diverter' })
      // inside the robot's own scene with nothing selected, the part is the open one
      install({ focusedPartId: 'robot' })
      runCommand('part.editBehavior')
      // ...and with one of its nodes selected, that node's part
      install({ selectedRigNode: { partId: 'belt', linkName: 'deck' } })
      runCommand('part.editBehavior')
    } finally {
      setCommandCtx(null)
    }
    expect(calls).toEqual(['focus robot', 'behavior oip.diverter', 'behavior oip.six-axis-robot', 'behavior oip.belt-conveyor'])
    expect(commandEnabledOn('part.openScene', { partId: 'robot' })).toBe(false) // no context installed: nothing to run
  })
})

describe('recovering scenes from older projects', () => {
  /** in-memory Storage (the Node test env has none) */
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
  const state = (s: Record<string, unknown> = {}) => ({ running: false, readOnly: false, collab: null, ...s })
  const ctx = (s: Record<string, unknown> = {}): CommandCtx => {
    const st = state(s)
    return { state: st, store: { getState: () => st } } as unknown as CommandCtx
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    downloaded.length = 0
  })

  it("downloads an older project's waiting scenes, offered only while some are waiting, and stops offering once they are", async () => {
    vi.stubGlobal('localStorage', fakeStorage())
    const waiting = getCommand('file.exportSplitOff')!
    expect(waiting.enabled?.(ctx())).toBe(false)
    const project = (name: string): ProjectJSON => ({ version: PROJECT_VERSION, name, scene: { version: SCENE_VERSION, parts: [] } })
    expect(parkSplitOff([project('Plant - Infeed'), project('Plant - Outfeed')]).ok).toBe(true)
    expect(waiting.enabled?.(ctx())).toBe(true)
    waiting.run(ctx())
    await vi.waitFor(() => expect(readParkedSplitOff()).toEqual([]))
    expect(downloaded).toEqual(['Plant - Infeed', 'Plant - Outfeed'])
    expect(waiting.enabled?.(ctx())).toBe(false)
  })
})
