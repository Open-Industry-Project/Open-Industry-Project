import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { CollabBridge } from '../collab/bridge'
import { forgetAllowedModules, ModuleGate } from '../collab/moduleTrust'
import { seedIfEmpty } from '../collab/provider'
import { metaMap, PLC_MODULE_META, readPlcModule, writePlcModule } from '../collab/schema'
import { PROJECT_VERSION } from '../core/project/project'
import { projectModule, moduleKey, type ProjectModule } from '../core/project/projectModule'
import { blankScene } from '../core/scene/scene'
import { sha256HexOfBytes } from '../core/sha256'
import { fixtureManifest, fixtureModule, type FixtureOptions } from '../plc/moduleFixture'
import { assembleProject, PROJECT_KEY, saveStoredProject } from './project/projectFile'
import { copyRoomToProjects } from './project/roomCopy'
import { CURRENT_DOC_KEY } from './project/documentStore'
import { noteSharedProject, startWriteBack } from './project/sharedProject'
import { plcModuleOf } from './program/plcModule'
import { EditorStore } from './store/store'

// A room's compiled program from a joining client's side. The peer is raw document writes.

const made = (name: string, o: FixtureOptions = {}, more: object = {}): ProjectModule => projectModule(name, fixtureModule(o), { ...fixtureManifest(sha256HexOfBytes(fixtureModule(o))), ...more })
const good = (name = 'line'): ProjectModule => made(name)
const evil = (name = 'line'): ProjectModule => made(name, { hangInit: true })
const ROOM = 'r-room'

let box: Map<string, string>
beforeEach(() => {
  box = new Map()
  vi.stubGlobal('localStorage', { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => void box.set(k, v), removeItem: (k: string) => void box.delete(k) })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

function join(doc: Y.Doc, gate = new ModuleGate(ROOM), readOnly = false): EditorStore {
  const store = new EditorStore()
  store.setCollabMode(true)
  if (readOnly) store.setReadOnly(true)
  new CollabBridge(store, doc, undefined, readOnly, () => 'Me', undefined, gate)
  return store
}
const peerPuts = (doc: Y.Doc, m: ProjectModule | null): void => writePlcModule(doc, m, 'remote')
/** everything the store can reach, as text: a held module's bytes may be in none of it */
const reach = (s: EditorStore): string => JSON.stringify([s.getState(), s.snapshotProject()])

describe("a room's compiled program", () => {
  it('is held when someone else put it there: the store has its name and hash and none of its bytes', () => {
    const doc = new Y.Doc()
    peerPuts(doc, evil())
    for (const readOnly of [false, true]) {
      const store = join(doc, new ModuleGate(ROOM), readOnly)
      const s = store.getState()
      expect(s.plcModule).toBeNull()
      expect(s.plcModuleHeld).toEqual({ name: 'line', key: moduleKey(evil()) })
      expect(plcModuleOf(s)?.state).toBe('held')
      expect(reach(store)).not.toContain(evil().data)
    }
    // the same question of a room that is allowed, so the check above can fail
    const gate = new ModuleGate(ROOM)
    gate.allow(moduleKey(evil()))
    expect(reach(join(doc, gate))).toContain(evil().data)
  })

  it('is held by default: a bridge given no gate allows none', () => {
    const doc = new Y.Doc()
    peerPuts(doc, good())
    const store = new EditorStore()
    store.setCollabMode(true)
    new CollabBridge(store, doc)
    expect(store.getState().plcModule).toBeNull()
  })

  it('runs once allowed, here and on the next open of this room, and in no other room', () => {
    const doc = new Y.Doc()
    peerPuts(doc, good())
    const gate = new ModuleGate(ROOM)
    const store = join(doc, gate)
    gate.allow(moduleKey(good()))
    expect(store.getState().plcModule).toEqual(good())
    expect(store.getState().plcModuleHeld).toBeNull()
    expect(plcModuleOf(store.getState())?.state).toBe('ready')
    expect(join(doc).getState().plcModule).not.toBeNull()
    expect(join(doc, new ModuleGate('r-other')).getState().plcModule).toBeNull()
  })

  it('asks again when it is replaced, even under the same name, and when only its manifest is', () => {
    const doc = new Y.Doc()
    peerPuts(doc, good())
    const gate = new ModuleGate(ROOM)
    gate.allow(moduleKey(good()))
    const store = join(doc, gate)
    expect(store.getState().plcModule).not.toBeNull()
    peerPuts(doc, evil())
    expect(store.getState().plcModule).toBeNull()
    expect(store.getState().plcModuleHeld?.key).toBe(moduleKey(evil()))
    peerPuts(doc, good())
    expect(store.getState().plcModule).not.toBeNull()
    peerPuts(doc, made('line', {}, { producer: 'x' }))
    expect(store.getState().plcModule).toBeNull()
  })

  it('is not asked about when this browser put it there, now or on a later open', () => {
    const doc = new Y.Doc()
    const store = join(doc)
    store.setPlcModule(good())
    expect(readPlcModule(doc).state).toBe('here')
    expect(store.getState().plcModule).not.toBeNull()
    expect(join(doc).getState().plcModule).toEqual(good())
    forgetAllowedModules() // takes back answers, and this was not one
    expect(join(doc).getState().plcModule).toEqual(good())
  })

  it('is asked about again once the answers are taken back in Settings', () => {
    const doc = new Y.Doc()
    peerPuts(doc, good())
    new ModuleGate(ROOM).allow(moduleKey(good()))
    expect(join(doc).getState().plcModule).not.toBeNull()
    forgetAllowedModules()
    expect(join(doc).getState().plcModule).toBeNull()
  })

  it('is left alone by a program edit of someone who may not run it', () => {
    const doc = new Y.Doc()
    peerPuts(doc, evil())
    const store = join(doc)
    store.loadStProgram('VAR x : BOOL; END_VAR\n')
    store.setStScanMs(40)
    store.setStProgram('VAR y : BOOL; END_VAR\n')
    const room = readPlcModule(doc)
    expect(room.state === 'here' && room.module).toEqual(evil())
  })

  it('is taken out, and put back by undo, by someone who may', () => {
    const doc = new Y.Doc()
    const store = join(doc)
    store.setPlcModule(good())
    store.setPlcModule(null)
    expect(readPlcModule(doc).state).toBe('none')
    store.undo()
    expect(store.getState().plcModule).toEqual(good())
  })

  it('travels with the seed of a room, and a peer gets the same bytes', () => {
    const doc = new Y.Doc()
    seedIfEmpty(doc, blankScene(), '', undefined, undefined, null, undefined, undefined, good())
    const peer = new Y.Doc()
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
    const room = readPlcModule(peer)
    expect(room.state === 'here' && room.module).toEqual(good())
  })

  it('that does not read is said so, and never runs', () => {
    for (const atom of ['{', '{}', '{"wasm":{"data":"AAAA"},"manifest":{"data":"!"}}', '{"wasm":{"data":"AAAA"},"manifest":{"data":"AAAA"}}', 'null', '7']) {
      const doc = new Y.Doc()
      metaMap(doc).set(PLC_MODULE_META, atom)
      const s = join(doc).getState()
      expect(s.plcModule, atom).toBeNull()
      expect(plcModuleOf(s)?.state, atom).toBe('failed')
    }
  })

  it('still arriving is neither run nor taken for gone', () => {
    const doc = new Y.Doc()
    metaMap(doc).set(PLC_MODULE_META, JSON.stringify({ name: 'line', wasm: { room: 'a'.repeat(64) }, manifest: { room: 'b'.repeat(64) } }))
    const s = join(doc).getState()
    expect(s.plcModuleHeld).toEqual({ name: 'line', key: null })
    expect(plcModuleOf(s)).toMatchObject({ state: 'held', message: expect.stringContaining('arriving') as string })
  })

  it('that is held refuses a copy of the room, which would not hold it', async () => {
    const doc = new Y.Doc()
    peerPuts(doc, evil())
    expect(await copyRoomToProjects(join(doc))).toMatch(/isn't allowed to run here/)
  })
})

describe("the owner's own project, written back from its room", () => {
  const shared = { docId: 'doc-1', room: 'e-room', project: 'Mine', server: null }
  const saved = (): { version: number; module?: { sha256: string } } => JSON.parse(box.get(PROJECT_KEY)!) as { version: number; module?: { sha256: string } }
  beforeEach(() => {
    vi.stubGlobal('location', { href: 'http://app.test/app/?room=e-room' })
    box.set(CURRENT_DOC_KEY, 'doc-1')
    expect(saveStoredProject({ ...assembleProject(blankScene(), '', [], 'Mine'), module: good() }).ok).toBe(true)
    noteSharedProject(shared)
  })

  it("keeps its module when a peer's, not allowed here, took its place", () => {
    const doc = new Y.Doc()
    peerPuts(doc, evil())
    startWriteBack(join(doc), shared)
    expect(saved().module?.sha256).toBe(good().sha256)
    expect(saved().version).toBe(PROJECT_VERSION)
  })

  it("keeps its module while the room's is still arriving", () => {
    const doc = new Y.Doc()
    metaMap(doc).set(PLC_MODULE_META, JSON.stringify({ name: 'line', wasm: { room: 'a'.repeat(64) }, manifest: { room: 'b'.repeat(64) } }))
    startWriteBack(join(doc), shared)
    expect(saved().module?.sha256).toBe(good().sha256)
  })

  it('loses it when it was taken out of the room, and takes one that was allowed', () => {
    const doc = new Y.Doc()
    const gate = new ModuleGate(ROOM)
    const now = startWriteBack(join(doc, gate), shared)
    expect(saved().module).toBeUndefined()
    expect(saved().version).toBe(PROJECT_VERSION)
    gate.allow(moduleKey(evil()))
    peerPuts(doc, evil())
    now()
    expect(saved().module?.sha256).toBe(evil().sha256)
  })
})

describe('a compiled program in a project of one', () => {
  const loaded = (): EditorStore => {
    const store = new EditorStore()
    store.loadProject({ ...assembleProject(blankScene(), 'VAR x : BOOL; END_VAR\n', [], 'P'), module: good() })
    return store
  }
  it('opens with the project, is saved with it, and is gone with the next one', () => {
    const store = loaded()
    expect(store.getState().plcModule).toEqual(good())
    expect(store.snapshotProject().module).toEqual(good())
    store.loadProject(assembleProject(blankScene(), '', [], 'Q'))
    expect(store.getState().plcModule).toBeNull()
    expect(store.snapshotProject().module).toBeUndefined()
  })

  it('is one undo step, and an edit to the text leaves it', () => {
    const store = loaded()
    store.setPlcModule(null)
    expect(store.snapshotProject().module).toBeUndefined()
    store.undo()
    expect(store.getState().plcModule).toEqual(good())
    store.redo()
    expect(store.getState().plcModule).toBeNull()
    store.undo()
    store.setStProgram('VAR z : BOOL; END_VAR\n')
    expect(store.getState().plcModule).toEqual(good())
  })

  it('is autosaved', () => {
    const store = loaded()
    store.setPlcModule(null)
    store.setPlcModule(good('again'))
    expect((JSON.parse(box.get(PROJECT_KEY)!) as { module?: { name: string } }).module?.name).toBe('again')
  })

  it('goes with a program that replaces it', () => {
    const store = loaded()
    store.loadStProgram('VAR y : BOOL; END_VAR\n')
    expect(store.getState().plcModule).toBeNull()
  })

  it('that this app cannot run says why, and the text is not run in its place', () => {
    const store = loaded()
    store.setPlcModule(made('old', {}, { oip: 2 }))
    expect(plcModuleOf(store.getState())).toMatchObject({ state: 'failed', message: expect.stringContaining('interface version 2') as string })
  })
})
