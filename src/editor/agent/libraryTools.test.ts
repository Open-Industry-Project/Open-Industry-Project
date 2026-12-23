import { afterEach, describe, expect, it, vi } from 'vitest'
import { manifestOfPackage, type PartPackage } from '../../core/parts/partPackage'
import { partFingerprint, withOrigin } from '../../core/parts/partOrigin'
import { clearPackages } from '../../core/parts/partRegistry'
import { buildPackage, type PackageManifest } from '../../sim/buildPackage'
import { EditorStore } from '../store/store'
import { callAgentTool, type AgentToolContext } from './tools'

function ctx(): AgentToolContext {
  return { store: new EditorStore(), controller: null }
}

afterEach(() => {
  vi.unstubAllGlobals()
  clearPackages()
})

describe('update_from_app', () => {
  const conveyor = (v: string) =>
    buildPackage({ id: 'test.belt', name: 'Belt', geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [2, 0.1, 0.6] }, offset: [0, 0, 0] }], joints: [] } }, `definePart({ step() { /* ${v} */ } })`)
  /** a project holding the app's v1 untouched, after the app has shipped v2 */
  function project(): AgentToolContext {
    const c = ctx()
    const v1 = conveyor('v1')
    c.store.setState({ bundledPackages: [conveyor('v2')], userPackages: [withOrigin(v1, 'app', partFingerprint(v1))] })
    return c
  }
  const behaviorOf = (c: AgentToolContext) => c.store.getState().userPackages.find((p) => p.id === 'test.belt')!.behavior

  it("takes the app's newer version of a built-in the project holds unchanged", async () => {
    const c = project()
    const r = await callAgentTool(c, 'manage_part_library', { action: 'update_from_app' })
    expect(r).toMatchObject({ ok: true, value: { updated: ['test.belt'] } })
    expect(behaviorOf(c)).toContain('v2')
    // nothing left to take
    expect(await callAgentTool(c, 'manage_part_library', { action: 'update_from_app' })).toMatchObject({ ok: true, value: { updated: [] } })
  })

  it('refuses in a view-only editor', async () => {
    const c = project()
    c.store.setState({ readOnly: true })
    const r = await callAgentTool(c, 'manage_part_library', { action: 'update_from_app' })
    expect(!r.ok && r.error).toMatch(/view-only/)
  })

  it('leaves a copy the project edited unless told to discard the edits', async () => {
    const c = project()
    const copy = c.store.getState().userPackages[0]!
    c.store.setState({ userPackages: [{ ...copy, behavior: 'definePart({ step() { /* mine */ } })' }] })
    const r = await callAgentTool(c, 'manage_part_library', { action: 'update_from_app' })
    expect(r).toMatchObject({ ok: true, value: { updated: [], skipped: [{ id: 'test.belt' }] } })
    expect(behaviorOf(c)).toContain('mine')
    expect(await callAgentTool(c, 'manage_part_library', { action: 'update_from_app', discardEdits: true })).toMatchObject({ ok: true, value: { updated: ['test.belt'] } })
    expect(behaviorOf(c)).toContain('v2')
  })
})

describe('the parts shelf, for an agent', () => {
  function transfer(name = 'Transfer'): PartPackage {
    return buildPackage(
      { id: 'acme.transfer', name, geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0] }], joints: [] } } as PackageManifest,
      'definePart({ step() {} })',
    )
  }

  function fakeShelf(parts: PartPackage[]) {
    const folders = new Map(parts.map((p) => [p.id, { manifestJson: JSON.stringify(manifestOfPackage(p)), behaviorSource: p.behavior }]))
    let writes = 0
    const api = {
      list: async () => ({ root: '/shelf', parts: [...folders].map(([id, f]) => ({ dir: `/shelf/${id}`, id, name: id, ...f })), problems: [] }),
      signature: async () => `/shelf|${writes}`,
      write: async (id: string, manifestJson: string, behaviorSource: string) => {
        folders.set(id, { manifestJson, behaviorSource })
        writes++
        return ''
      },
      pickFolder: async () => null,
      reveal: async () => '',
    }
    vi.stubGlobal('oipShelf', api)
    return folders
  }

  async function ok(c: AgentToolContext, name: string, args: unknown = {}): Promise<unknown> {
    const r = await callAgentTool(c, name, args)
    if (!r.ok) throw new Error(`${name} refused: ${r.error}`)
    return r.value
  }

  async function refused(c: AgentToolContext, name: string, args: unknown = {}): Promise<string> {
    const r = await callAgentTool(c, name, args)
    if (r.ok) throw new Error(`${name} did not refuse`)
    return r.error
  }

  it('lists what the shelf holds with its status here, and takes a part into the project', async () => {
    fakeShelf([transfer()])
    const c = ctx()
    const listed = (await ok(c, 'get_catalog', { external: 'shelf' })) as { parts: { id: string; status: string; shelfText: { name: string } }[] }
    expect(listed.parts).toEqual([{ id: 'acme.transfer', status: 'notInProject', shelfText: { name: 'Transfer' } }])
    expect(await ok(c, 'manage_part_library', { action: 'install_shelf', id: 'acme.transfer' })).toMatchObject({ status: 'upToDate', was: 'notInProject' })
    expect(c.store.getState().userPackages.find((p) => p.id === 'acme.transfer')?.origin?.shelf).toBeDefined()
  })

  it("replaces the project's copy only when asked", async () => {
    const folders = fakeShelf([transfer()])
    const c = ctx()
    await ok(c, 'manage_part_library', { action: 'install_shelf', id: 'acme.transfer' })
    const newer = transfer('Transfer v2')
    folders.set(newer.id, { manifestJson: JSON.stringify(manifestOfPackage(newer)), behaviorSource: newer.behavior })
    expect(await refused(c, 'manage_part_library', { action: 'install_shelf', id: 'acme.transfer' })).toMatch(/update: true/)
    await ok(c, 'manage_part_library', { action: 'install_shelf', id: 'acme.transfer', update: true })
    expect(c.store.getState().userPackages.find((p) => p.id === 'acme.transfer')?.name).toBe('Transfer v2')
  })

  it("puts the project's version on the shelf, and over another version only with replace", async () => {
    const folders = fakeShelf([])
    const c = ctx()
    c.store.addUserPackage(transfer())
    expect(await ok(c, 'manage_part_library', { action: 'put_on_shelf', id: 'acme.transfer' })).toMatchObject({ replaced: false })
    expect(JSON.parse(folders.get('acme.transfer')!.manifestJson).name).toBe('Transfer')
    expect(await ok(c, 'manage_part_library', { action: 'put_on_shelf', id: 'acme.transfer' })).toMatchObject({ note: expect.stringMatching(/already on the shelf/) })
    const mine = c.store.getState().userPackages.find((p) => p.id === 'acme.transfer')!
    c.store.addUserPackage({ ...mine, name: 'Transfer, edited here' })
    const other = transfer('Transfer, from a teammate')
    folders.set(other.id, { manifestJson: JSON.stringify(manifestOfPackage(other)), behaviorSource: other.behavior })
    expect(await refused(c, 'manage_part_library', { action: 'put_on_shelf', id: 'acme.transfer' })).toMatch(/replace: true/)
    expect(await ok(c, 'manage_part_library', { action: 'put_on_shelf', id: 'acme.transfer', replace: true })).toMatchObject({ replaced: true })
    expect(JSON.parse(folders.get('acme.transfer')!.manifestJson).name).toBe('Transfer, edited here')
  })
})
