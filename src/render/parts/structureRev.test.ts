import { afterEach, describe, expect, it } from 'vitest'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { assetsBusy, onModelLoadProgress } from '../assetActivity'
import { partOf, recordPort, rigPackage, testFactory } from '../scene/fixture'
import { fixtureGlb } from '../scene/fixtureGlb'

function fixture() {
  const bytes = fixtureGlb({
    nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  }, [{ min: [0, 0, 0], max: [1, 1, 1] }])
  const pkg = rigPackage({ kind: 'rig', joints: [], links: [
    { name: 'post', offset: [0, 0, 0], shape: { kind: 'box', size: [1, 1, 1] } },
    { name: 'arm', offset: [1, 0, 0], shape: { kind: 'mesh', asset: 'arm' } },
  ] })
  pkg.assets = [{ id: 'arm', mime: 'model/gltf-binary', data: Buffer.from(bytes).toString('base64') }]
  registerPackage(pkg)
  const f = testFactory()
  const a = partOf(pkg.id)
  const b = partOf(pkg.id, {}, 'b')
  const warm = () => f.factory.warm(a)
  const prepared = () => f.factory.templates.get(a, pkg)
  return { ...f, a, b, warm, prepared }
}

afterEach(clearPackages)

describe('scene revision during speculative loading', () => {
  it('tracks both the initial primitive and the asynchronous model in a live scene', async () => {
    const f = fixture()
    const start = f.table.revision
    f.sync(f.a)
    const pending = f.table.revision
    expect(assetsBusy()).toBe(true)
    expect(pending).toBeGreaterThan(start)
    expect(f.machine().slots).toHaveLength(1)
    await Promise.all(f.machine().template.models)
    expect(f.table.revision).toBeGreaterThan(pending)
    expect(f.machine().slots).toHaveLength(2)
    f.dispose()
  })

  it('reserves no live rows during warm or after its asynchronous completion', async () => {
    const f = fixture()
    const { port, events } = recordPort()
    const start = f.table.revision
    const progress: number[] = []
    const off = onModelLoadProgress(n => progress.push(n))
    f.warm()
    off()
    expect(progress).toEqual([0])
    expect(assetsBusy()).toBe(false)
    expect(f.table.revision).toBe(start)
    expect(f.prepared().models).toHaveLength(1)
    expect((await Promise.all(f.prepared().models))[0]).toHaveLength(1)
    f.table.flush(port)
    expect(events).toEqual([])
    expect(f.table.revision).toBe(start)
    expect(f.table.stats.instances).toBe(0)
    f.dispose()
  })

  it('adopts a prepared model and invalidates the live layout', async () => {
    const f = fixture()
    f.warm()
    const prepared = f.prepared()
    await Promise.all(prepared.models)
    const start = f.table.revision
    f.sync(f.a)
    await Promise.all(f.machine().template.models)
    expect(f.machine().template).toBe(prepared)
    expect(f.table.revision).toBeGreaterThan(start)
    expect([...f.table.visible()].map(s => s.owner.link)).toEqual(['post', 'arm'])
    f.dispose()
  })

  it('keeps the other user of a pending model live when one part disappears', async () => {
    const f = fixture()
    f.warm()
    f.sync(f.a, f.b)
    const loading = f.machine().template.models
    f.sync(f.b)
    const rev = f.table.revision
    await Promise.all(loading)
    expect(f.table.revision).toBe(rev + 1)
    expect([...f.table.visible()].map(s => s.owner.partId)).toEqual(['b', 'b'])
    f.dispose()
  })

  it('never restores removed geometry when a pending model finishes', async () => {
    const f = fixture()
    f.sync(f.a)
    const loading = f.machine().template.models
    f.sync()
    const rev = f.table.revision
    await Promise.all(loading)
    expect(f.table.revision).toBe(rev)
    expect(f.table.stats.instances).toBe(0)
    f.dispose()
  })
})
