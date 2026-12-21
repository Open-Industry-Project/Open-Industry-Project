import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prepareScriptCompiler } from '../../core/parts/oipRuntime'
import { unregisterPackage } from '../../core/parts/partRegistry'
import { callAgentTool } from '../agent/tools'
import { importPartsFolder } from '../parts/packageSource'
import { readShelf } from '../parts/partShelf'
import { EditorStore } from '../store/store'
import { openFolderForAgent } from './desktopProjectBridge'

// Headless validation preloads the compiler. Exercise the editor's first read
// while still using the real compiler for successful imports.
vi.mock('../../core/parts/oipRuntime', async importOriginal => {
  const runtime = await importOriginal<typeof import('../../core/parts/oipRuntime')>()
  return { ...runtime, scriptCompilerReady: () => false, prepareScriptCompiler: vi.fn(runtime.prepareScriptCompiler) }
})

const prepare = vi.mocked(prepareScriptCompiler)
const geometry = { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0.5, 0] }], joints: [] }
function part(id: string, behaviorSource: string) {
  return { dir: '/parts/' + id, id, name: id, manifestJson: JSON.stringify({ id, name: id, geometry }), behaviorSource }
}
const js = part('test.plain', 'definePart({ step() {} })')
const counter = part('test.counter', '// Counter\noip Cycle { output count: dint = "Cycles"; state n: number = 0; next n = n + 1; write count = n; }')

function desktop(...parts: ReturnType<typeof part>[]) {
  const scan = { root: '/parts', parts, problems: [] }
  vi.stubGlobal('window', { oipParts: { pickWorkspace: async () => scan } })
  return { list: async () => scan }
}

beforeEach(() => { prepare.mockReset() })
afterEach(() => {
  unregisterPackage(js.id)
  unregisterPackage(counter.id)
  vi.unstubAllGlobals()
})

it('leaves the compiler unloaded for JavaScript folders, shelves and drafts', async () => {
  const store = new EditorStore()
  const shelf = desktop(js)
  await importPartsFolder(store)
  expect(store.getState().userPackages[0]?.id).toBe(js.id)
  expect((await readShelf(shelf)).parts[0]?.id).toBe(js.id)
  const draft = await callAgentTool({ store, controller: null }, 'check_part', { manifest: { geometry }, behavior: js.behaviorSource })
  expect(draft).toMatchObject({ ok: true, value: { ok: true } })
  expect(prepare).not.toHaveBeenCalled()
})

it('reports a compiler failure per part and can retry a mixed folder', async () => {
  const store = new EditorStore()
  const shelf = desktop(js, counter)
  prepare.mockRejectedValueOnce(Error('offline'))
  await importPartsFolder(store)
  expect(store.getState().userPackages.map(p => p.id)).toEqual([js.id])
  expect(store.getState().packageBuildErrors[counter.id]).toContain('offline')
  await importPartsFolder(store)
  expect(store.getState().userPackages.find(p => p.id === counter.id)?.behavior).toBe(counter.behaviorSource)
  expect(store.getState().packageBuildErrors[counter.id]).toBeUndefined()
  expect(prepare).toHaveBeenCalledTimes(2)
  expect((await readShelf(shelf)).parts.map(p => p.id)).toEqual([js.id, counter.id])
  expect(prepare).toHaveBeenCalledTimes(3)
})

it('reports a failed compiler load when opening a project or checking a draft', async () => {
  const store = new EditorStore()
  const root = '/project'
  const files = [{ path: 'parts/test.counter/behavior.oips', contents: counter.behaviorSource }]
  vi.stubGlobal('window', { oipProject: { readAt: async () => ({ root, docId: null, files }) } })
  prepare.mockRejectedValueOnce(Error('offline'))
  expect(await openFolderForAgent(store, root)).toEqual({ error: expect.stringContaining('offline') })
  prepare.mockRejectedValueOnce(Error('offline'))
  const draft = await callAgentTool({ store, controller: null }, 'check_part', { manifest: { geometry }, behavior: counter.behaviorSource })
  expect(draft).toMatchObject({ ok: true, value: { ok: false, diagnostics: [{ kind: 'load', message: expect.stringContaining('offline') }] } })
})
