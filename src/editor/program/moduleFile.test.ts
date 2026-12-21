import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assembleProject } from '../project/projectFile'
import { blankScene } from '../../core/scene/scene'
import { MAX_MODULE_FILE_BYTES } from '../../core/project/projectModule'
import { sha256HexOfBytes } from '../../core/sha256'
import { fixtureManifest, fixtureModule, type FixtureOptions } from '../../plc/moduleFixture'
import { AGENT_TOOLS, type AgentToolContext } from '../agent/tools'
import { COMMANDS } from '../commands'
import { EditorStore } from '../store/store'
import { liveChanges } from '../controller/liveChanges'
import { loadAndWatchModule, loadModuleBytes, loadModuleFiles, modulePair, type ModuleWatchApi } from './moduleFile'
import { importStFile } from './stFileTransfer'

const TEXT = 'PROGRAM Main\nVAR a : BOOL; END_VAR\na := TRUE;\nEND_PROGRAM\n'
const file = (name: string, contents: Uint8Array<ArrayBuffer> | string, size?: number): File => {
  const f = new File([contents], name)
  if (size !== undefined) Object.defineProperty(f, 'size', { value: size })
  return f
}
const wasm = (o: FixtureOptions = {}, name = 'line.wasm'): File => file(name, fixtureModule(o))
const manifest = (o: FixtureOptions = {}, more: object = {}): File => file('line.json', JSON.stringify({ ...fixtureManifest(sha256HexOfBytes(fixtureModule(o))), ...more }))

let store: EditorStore
beforeEach(() => {
  store = new EditorStore()
  store.loadProject(assembleProject(blankScene(), TEXT, [], 'P'))
})
const report = (): string => {
  const r = store.getState().stFileReport
  return r ? [r.tone, r.headline, r.detail, ...r.items].join(' | ') : ''
}
const load = (...files: File[]): Promise<boolean> => loadModuleFiles(store, files)

describe('loading a compiled program from its files', () => {
  it('takes the two in either order, names it after the module, and is one undo step', async () => {
    for (const files of [[wasm(), manifest()], [manifest(), wasm()]]) {
      expect(await load(...files)).toBe(true)
      expect(store.getState().plcModule?.name).toBe('line')
      store.undo()
      expect(store.getState().plcModule).toBeNull()
    }
    expect(store.getState().stProgram).toBe(TEXT)
  })

  it('refuses anything else, says why, and leaves the project as it was', async () => {
    const cases: [File[], RegExp][] = [
      [[wasm()], /Pick both of its files together/],
      [[manifest()], /Pick both of its files together/],
      [[wasm(), manifest(), file('x.txt', 'x')], /line\.wasm, line\.json, x\.txt/],
      [[wasm(), wasm({}, 'b.wasm')], /Pick both/],
      [[wasm(), file('line.json', '{')], /line\.json is not valid JSON/],
      [[wasm(), file('line.json', 'null')], /must hold a compiled program/],
      [[wasm(), file('line.json', '[]')], /must hold a compiled program/],
      [[wasm(), manifest({ pages: 2 })], /of another module/],
      [[wasm(), manifest({}, { oip: 2 })], /interface version 2/],
      [[wasm({ pages: 2000 }), manifest({ pages: 2000 })], /MB of memory/],
      [[file('line.wasm', 'not wasm'), file('line.json', JSON.stringify(fixtureManifest(sha256HexOfBytes(new TextEncoder().encode('not wasm')))))], /not WebAssembly/],
      [[file('line.wasm', ''), manifest()], /not base64/],
    ]
    for (const [files, why] of cases) {
      expect(await load(...files), String(why)).toBe(false)
      expect(report(), String(why)).toMatch(why)
      expect(report()).toMatch(/^error \| .*Nothing was loaded/)
      expect(store.getState().plcModule).toBeNull()
    }
  })

  it('does not read a file that is too large', async () => {
    const big = file('line.wasm', 'x', MAX_MODULE_FILE_BYTES + 1)
    const read = vi.spyOn(big, 'arrayBuffer')
    expect(await load(big, manifest())).toBe(false)
    expect(read).not.toHaveBeenCalled()
    expect(report()).toMatch(/larger than 16 MB/)
  })

  it('a file that cannot be read is said so', async () => {
    const gone = wasm()
    vi.spyOn(gone, 'arrayBuffer').mockRejectedValue(new Error('gone'))
    expect(await load(gone, manifest())).toBe(false)
    expect(report()).toMatch(/could not be read: gone/)
  })

  it('is not still reported once it is out, or once undo has put another in its place', async () => {
    for (const away of [() => store.setPlcModule(null), () => store.undo()]) {
      await load(wasm(), manifest())
      expect(report()).toMatch(/Loaded line/)
      away()
      expect(report()).toBe('')
    }
  })

  it('replaces the one that is there, and a failed load does not', async () => {
    await load(wasm(), manifest())
    await load(wasm({}, 'second.wasm'), manifest())
    expect(store.getState().plcModule?.name).toBe('second')
    await load(wasm(), file('line.json', '{'))
    expect(store.getState().plcModule?.name).toBe('second')
  })

  it('does nothing on a view-only link, also one that became so while the files were read', async () => {
    const slow = wasm()
    vi.spyOn(slow, 'arrayBuffer').mockImplementation(() => {
      store.setReadOnly(true)
      return Promise.resolve(fixtureModule().buffer)
    })
    expect(await load(slow, manifest())).toBe(false)
    expect(await load(wasm(), manifest())).toBe(false)
    expect(store.getState().plcModule).toBeNull()
  })

  it('takes the bytes and the manifest a client of the live link sent, by the same path', async () => {
    const bytes = fixtureModule()
    const m = fixtureManifest(sha256HexOfBytes(bytes))
    const load = liveChanges({ store } as unknown as Parameters<typeof liveChanges>[0]).load
    expect(await load('sent', bytes, m)).toBeNull()
    expect([store.getState().plcModule?.name, report()]).toEqual(['sent', expect.stringMatching(/^ok \| Loaded sent/)])
    store.undo()
    expect(store.getState().plcModule).toBeNull()
    expect(await load('sent', bytes, { ...m, oip: 2 })).toMatch(/interface version 2/)
    expect(report()).toMatch(/^error \| .*Nothing was loaded/)
    expect(await load('sent', bytes, null)).toMatch(/must hold a compiled program/)
    expect(store.getState().plcModule).toBeNull()
    store.setReadOnly(true)
    expect(loadModuleBytes(store, 'sent', bytes, m)).toMatch(/view-only/)
    expect(store.getState().plcModule).toBeNull()
  })

  it('pairs by kind, whatever their names', () => {
    const f = (name: string): { name: string } => ({ name })
    expect(modulePair([f('A.WASM'), f('b.JSON')])).toEqual({ wasm: f('A.WASM'), manifest: f('b.JSON') })
    expect(modulePair([])).toBeNull()
    expect(modulePair([f('wasm'), f('json')])).toBeNull()
  })
})

describe('the program text beside a compiled program', () => {
  const command = (id: string): (typeof COMMANDS)[number] => COMMANDS.find((c) => c.id === id)!
  const ctx = (): Parameters<NonNullable<(typeof COMMANDS)[number]['enabled']>>[0] => ({ store, state: store.getState(), controller: null, ui: {} }) as never
  const held = { name: 'theirs', key: 'a'.repeat(64) }

  it('is not edited by anything that says nothing of the program, and the store says so to no one by accident', async () => {
    await load(wasm(), manifest())
    const before = store.getState()
    store.commitProgram('Edit', { source: 'x' })
    expect(store.getState().stProgram).toBe(TEXT)
    expect(store.getState().scene).toBe(before.scene)
    // nor beside one this browser may not run
    store.setPlcModule(null)
    store.setState({ plcModuleHeld: held })
    store.commitProgram('Edit', { source: 'x' })
    expect(store.getState().stProgram).toBe(TEXT)
    store.setState({ plcModuleHeld: null })
    // with the program text running, the same edit is made
    store.setPlcModule(null)
    store.commitProgram('Edit', { source: 'x' })
    expect(store.getState().stProgram).toBe('x')
  })

  it('is not assigned I/O, and the command says why', async () => {
    store.setState({ scene: { ...store.getState().scene, parts: [{ id: 'g', type: 'group', position: [0, 0, 0], rotationY: 0, params: {} }] as never } })
    for (const id of ['sim.assignIo', 'file.importIoList']) {
      expect(command(id).enabled!(ctx()), id).toBe(true)
      store.setState({ plcModuleHeld: held })
      expect(command(id).enabled!(ctx()), id).toBe(false)
      expect(command(id).disabledReason!(ctx()), id).toMatch(/runs a compiled program/)
      store.setState({ plcModuleHeld: null })
    }
    await load(wasm(), manifest())
    expect(command('sim.assignIo').enabled!(ctx())).toBe(false)
  })

  it('is refused to the agent, which would report an edit that changed nothing', async () => {
    const tool = (name: string, args: object): unknown => AGENT_TOOLS.find((x) => x.name === name)!.run({ store, controller: null } as unknown as AgentToolContext, args as Record<string, unknown>)
    const tries: [string, object][] = [
      ['set_program', { source: 'x' }],
      ['apply_edits', { edits: [{ op: 'rename_tag', from: 'a', to: 'b', pou: 'Main' }] }],
      ['configure_controller', { action: 'assign_io' }],
      ['set_program', { pou: 'Main', source: 'x' }],
    ]
    await load(wasm(), manifest())
    for (const [name, args] of tries) await expect((async () => tool(name, args))(), name).rejects.toThrow(/runs the compiled program "line"/)
    expect(await tool('get_program', {})).toMatchObject({ compiledProgram: { name: 'line' }, source: TEXT })
    store.setPlcModule(null)
    store.setState({ plcModuleHeld: held })
    for (const [name, args] of tries) await expect((async () => tool(name, args))(), name).rejects.toThrow(/runs the compiled program "theirs"/)
    store.setState({ plcModuleHeld: null })
    expect(await tool('get_program', {})).not.toHaveProperty('compiledProgram')
    await tool('apply_edits', { edits: [{ op: 'rename_tag', from: 'a', to: 'b', pou: 'Main' }] })
    expect(store.getState().stProgram).toMatch(/b : BOOL/)
  })

  it('a program imported takes its place, and one undo puts both back', async () => {
    await load(wasm(), manifest())
    await importStFile(store, file('new.st', 'PROGRAM New\nVAR z : BOOL; END_VAR\nz := TRUE;\nEND_PROGRAM\n'))
    expect(store.getState().plcModule).toBeNull()
    expect(store.getState().stProgram).toMatch(/z : BOOL/)
    expect(report()).toMatch(/replaced the compiled program “line”/)
    store.undo()
    expect(store.getState().plcModule?.name).toBe('line')
    expect(store.getState().stProgram).toBe(TEXT)
  })

  it('is not imported over in a room that holds one this browser may not run', async () => {
    store.setState({ plcModuleHeld: held })
    await importStFile(store, file('new.st', 'PROGRAM New\nEND_PROGRAM\n'))
    expect(store.getState().stProgram).toBe(TEXT)
    expect(report()).toMatch(/^error .*“theirs”/)
  })

  it('Remove is offered only where there is one to remove, and says why not', async () => {
    const remove = command('plc.removeModule')
    expect(remove.enabled!(ctx())).toBe(false)
    expect(remove.disabledReason!(ctx())).toMatch(/runs its program text/)
    store.setState({ plcModuleHeld: held })
    expect(remove.enabled!(ctx())).toBe(false)
    expect(remove.disabledReason!(ctx())).toMatch(/not been allowed/)
    store.setState({ plcModuleHeld: null })
    await load(wasm(), manifest())
    expect(remove.enabled!(ctx())).toBe(true)
    remove.run(ctx() as never)
    expect(store.getState().plcModule).toBeNull()
    store.setReadOnly(true)
    expect(command('plc.loadModule').enabled!(ctx())).toBe(false)
  })
})

describe('loading it again when its files are written', () => {
  const name = 'oipModuleWatch'
  let changed: Parameters<ModuleWatchApi['onChange']>[0] | null = null
  let watching = 0
  beforeEach(() => {
    changed = null
    watching = 0
    const api: ModuleWatchApi = { watch: () => void (watching = 1), unwatch: () => void (watching = 0), onChange: (cb) => ((changed = cb), () => (changed = null)) }
    Object.defineProperty(globalThis, name, { value: api, configurable: true })
  })
  afterEach(() => {
    Reflect.deleteProperty(globalThis, name)
  })
  const build = async (o: FixtureOptions): Promise<void> => {
    changed?.({ wasm: fixtureModule(o), json: new Uint8Array(await manifest(o).arrayBuffer()) })
    await new Promise((r) => setTimeout(r, 20))
  }
  const held = (): string | undefined => store.getState().plcModule?.sha256
  const sha = (o: FixtureOptions): string => sha256HexOfBytes(fixtureModule(o))

  it('takes one build after another, each an undo step', async () => {
    expect(await loadAndWatchModule(store, [wasm(), manifest()])).toBe(true)
    expect(watching).toBe(1)
    await build({ pages: 2 })
    expect(held()).toBe(sha({ pages: 2 }))
    await build({ pages: 3 })
    expect(held()).toBe(sha({ pages: 3 }))
    store.undo()
    expect(held()).toBe(sha({ pages: 2 }))
  })

  it('stops at a program that is not the one it loaded, or none', async () => {
    for (const other of [() => store.setPlcModule(null), () => store.undo(), () => void store.loadProject(assembleProject(blankScene(), TEXT, [], 'Q'))]) {
      await loadAndWatchModule(store, [wasm(), manifest()])
      other()
      const was = held()
      await build({ pages: 2 })
      expect([held(), watching, changed]).toEqual([was, 0, null])
    }
  })

  it('watches nothing that did not load, and one pair at a time', async () => {
    await loadAndWatchModule(store, [wasm(), manifest({ pages: 2 })])
    expect(watching).toBe(0)
    await loadAndWatchModule(store, [wasm(), manifest()])
    await loadAndWatchModule(store, [wasm({ pages: 2 }), manifest({ pages: 2 })])
    expect(watching).toBe(1)
  })
})
