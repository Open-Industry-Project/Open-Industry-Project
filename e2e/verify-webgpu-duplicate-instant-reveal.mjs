// Edits create scene rows immediately. Batch growth and GPU work belong
// to the next draw. A new package uses the same device pipelines too.
import assert from 'node:assert/strict'
import { startServer } from './_server.mjs'
import { gpuDemo, hardware } from './_gpuDemo.mjs'
import { auditRows, rendered } from './_viewport.mjs'

await gpuDemo(await startServer(), async page => {
  for (const group of [false, true]) {
    const copy = await page.evaluate(group => {
      const { store, view } = window.__oip
      const { factory } = view.session
      const { machines } = factory
      const parts = store.getState().scene.parts
      const parents = new Set(parts.map(p => p.parent))
      const children = p => [...factory.members([p.id])].filter(id => machines.get(id)?.visible)
      const root = group
        ? parts.filter(p => p.type === 'group' && !p.parent).sort((a, b) => children(b).length - children(a).length)[0]
        : parts.find(p => p.packageId === 'oip.roller-conveyor' && !parents.has(p.id) && machines.get(p.id)?.visible)
      if (!root) throw Error('No source for duplicate')
      const before = new Set(parts.map(p => p.id))
      const expected = children(root).length
      store.select(root.id)
      const commands = () => {
        const { bundles, colour, depth } = window.viewportCommands
        return [bundles, colour, depth]
      }
      const start = commands()
      const time = performance.now()
      store.duplicateSelection()
      const ms = performance.now() - time
      const end = commands()
      const ids = store.getState().scene.parts.filter(p => !before.has(p.id) && machines.get(p.id)?.visible).map(p => p.id)
      return { ids, expected, ms, start, end }
    }, group)
    assert.ok(group ? copy.expected >= 10 : copy.expected === 1)
    assert.equal(copy.ids.length, copy.expected, 'Duplicate lost a visible machine')
    assert.deepEqual(copy.end, copy.start, 'The commit recorded a bundle or submitted a draw')
    if (!group) assert.ok((await hardware(page, copy.ids[0])).count > 0)
    await rendered(page)
    await page.evaluate(auditRows)
    assert.ok(await page.evaluate(ids => ids.every(id => {
      const m = window.__oip.view.session.factory.machines.get(id)
      return m?.visible && !m.pending
    }), copy.ids))
    console.log('Visible copies', copy.ids.length, 'commit ms', copy.ms)
    await page.evaluate(() => window.__oip.store.undo())
    await rendered(page)
    assert.ok(await page.evaluate(ids => ids.every(id => !window.__oip.view.session.factory.machines.has(id)), copy.ids))
  }

  await page.evaluate(() => {
    const { store, getPackage } = window.__oip
    const source = getPackage('oip.roller-conveyor')
    const pkg = { ...JSON.parse(JSON.stringify(source)), id: 'test.fresh-kind' }
    const params = Object.fromEntries(Object.entries(pkg.params).filter(([, spec]) => 'default' in spec).map(([k, spec]) => [k, spec.default]))
    const part = { id: 'fresh', type: 'part', packageId: pkg.id, position: [0, 0.5, 0], rotationY: 0, name: 'Fresh', params }
    store.loadScene({ version: store.getState().scene.version, parts: [part], packages: [pkg] })
  })
  await rendered(page)
  assert.ok((await hardware(page, 'fresh')).count > 0)
  await page.evaluate(auditRows)
})
