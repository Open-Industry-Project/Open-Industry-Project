// Follow a parcel across worker publication, a hold and release, then seek
// across both ownership changes in the editor's actual recording.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const { url, vite } = await startServer()
let browser
try {
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0, 320)) })
  await page.goto(url + '?hook')
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.store.getState().bundledPackages.some(p => p.id === 'oip.box') &&
    !window.__oip.assetsBusy(), null, { timeout: 120000 })
  await page.evaluate(() => {
    const { store } = window.__oip
    const box = store.getState().bundledPackages.find(p => p.id === 'oip.box')
    if (box.params.cargoModel?.default !== 'rigid') throw Error('Expected a rigid Box by default')
    const params = { length: .6, height: .3, width: .4, mass: 2 }
    store.loadScene({
      ...store.getState().scene, packages: [box], parts: [
        { id: 'parcel', type: 'part', packageId: box.id, position: [-.6, .35, 0], rotationY: 0,
          params: { ...params, color: '#3399cc' } },
        { id: 'rigid', type: 'part', packageId: box.id, position: [.6, .35, 0], rotationY: 0, params },
      ],
    })
    store.select('parcel')
  })
  const model = page.locator('[data-param="cargoModel"] select')
  assert.equal(await model.inputValue(), 'rigid')
  await model.selectOption('softParcel')
  await page.waitForFunction(() => !window.__oip.assetsBusy() &&
    [...window.__oip.view.session.factory.cargo.bodies.values()].some(m => m.partId === 'rigid'), null, { timeout: 60000 })
  await page.evaluate(() => {
    const { controller, view } = window.__oip
    view.setCameraPose({ px: 0, py: 1.6, pz: 3, tx: 0, ty: .15, tz: 0 }, { instant: true })
    controller.recording.enable(true)
    controller.run()
  })
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 1, null, { timeout: 60000 })

  let parcelId
  async function check(label, soft, replayTime) {
    const result = await page.evaluate(time => {
      const { controller, view } = window.__oip
      const recording = controller.recording
      if (time !== null) recording.seek(time)
      const f = time === null ? controller.lastFrame : recording.preview?.frame
      if (!f) throw Error('Missing frame at ' + time)
      const pick = part => {
        const i = f.partIds.indexOf(part) * 3
        if (i < 0) throw Error('Missing ' + part)
        const point = view.worldToScreen(f.positions[i], f.positions[i + 1], f.positions[i + 2])
        return point.visible ? view.pickBox(point.x, point.y) : null
      }
      const shells = (f.deformations ?? []).map(({ id, positions }) => {
        if (!(positions instanceof Float32Array) || !positions.every(Number.isFinite)) throw Error('Invalid parcel vertices')
        const i = f.ids.indexOf(id)
        window.parcelShell = positions.slice()
        window.parcelCenter = f.positions.slice(i * 3, i * 3 + 3)
        const y = positions.filter((_, i) => i % 3 === 1)
        return { id, count: positions.length / 3, bottom: Math.min(...y), top: Math.max(...y) }
      })
      const rigid = [...view.session.factory.cargo.bodies.values()].filter(m => !m.soft).map(m => m.partId).sort()
      return {
        t: f.simTime, id: f.ids[f.partIds.indexOf('parcel')], shells, rigid,
        parcelPick: pick('parcel'), rigidPick: pick('rigid'),
      }
    }, replayTime ?? null)
    parcelId ??= result.id
    assert.equal(result.id, parcelId, label + ' changed cargo id')
    assert.deepEqual(result.rigid, soft ? ['rigid'] : ['parcel', 'rigid'], label + ' rigid draw rows')
    assert.equal(result.parcelPick?.frameId, parcelId, label + ' parcel pick')
    assert.equal(result.parcelPick?.color, '#3399cc', label + ' parcel tint')
    assert.equal(result.rigidPick?.partId, 'rigid', label + ' rigid pick')
    assert.equal(result.shells.length, soft ? 1 : 0, label + ' shell count')
    if (soft) {
      const shell = result.shells[0]
      assert.equal(shell.id, parcelId)
      assert.equal(shell.count, 130)
      assert.ok(Math.abs(shell.bottom) < .05 && shell.top > .1, label + ' ' + JSON.stringify(shell))
    }
    console.log('PASS', label, result.t, result.shells)
    return result.t
  }

  // Wait for the recorder worker to save a frame from the current phase
  // before changing the model again. Its sampling interval is adaptive.
  async function recorded(t) {
    await page.waitForFunction(at => window.__oip.controller.recording.history.end >= at, t, { timeout: 30000 })
    return page.evaluate(() => window.__oip.controller.recording.history.end)
  }
  async function togglePin(active) {
    const t = await page.evaluate(() => {
      const { store, controller } = window.__oip
      store.select('parcel')
      controller.useSelection()
      return controller.lastFrame.simTime
    })
    await page.waitForFunction(({ t, active }) => {
      const f = window.__oip.controller.lastFrame
      return f?.simTime > t + .5 && !!f.deformations?.length === !active
    }, { t, active }, { timeout: 30000 })
  }
  const loose = await recorded(await check('worker', true))
  await togglePin(true)
  const held = await recorded(await check('pinned', false))
  await togglePin(false)
  const released = await recorded(await check('released', true))
  await check('replay held', false, held)
  await check('replay loose', true, loose)
  await check('replay released', true, released)
  await page.evaluate(() => window.__oip.controller.stop())
  await page.waitForFunction(() => !window.__oip.assetsBusy() && [...window.__oip.view.session.factory.cargo.bodies.values()].filter(m => !m.soft).length === 2)
  const hits = await page.evaluate(async () => {
    const { view } = window.__oip
    const f = view.session.factory.cargo.previous
    const i = f.partIds.indexOf('parcel')
    const id = f.ids[i]
    const [tx, ty, tz] = f.positions.slice(i * 3, i * 3 + 3)
    const camera = { tx, ty, tz, px: tx, py: ty + 3, pz: tz + 0.001 }
    view.setCameraPose(camera, { instant: true })
    const projection = view.worldToScreen(tx + .28, ty, tz)
    const center = view.worldToScreen(tx, ty, tz)
    const sample = async positions => {
      view.applyBoxFrame({ ...f, deformations: [{ id, positions }] })
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      return [view.pickBox(projection.x, projection.y)?.frameId, view.pickBox(center.x, center.y)?.frameId]
    }
    const wide = window.parcelShell.slice()
    for (let k = 0; k < wide.length; k += 3) {
      wide[k] = (wide[k] - window.parcelCenter[0]) * 1.1 + tx
      wide[k + 1] += ty - window.parcelCenter[1]
      wide[k + 2] += tz - window.parcelCenter[2]
    }
    const narrow = wide.map((x, j) => j % 3 === 0 ? tx + (x - tx) * .4 : x)
    return { id, wide: await sample(wide), narrow: await sample(narrow), wideAgain: await sample(wide) }
  })
  assert.deepEqual(hits.wide, [hits.id, hits.id])
  assert.deepEqual(hits.narrow, [undefined, hits.id])
  assert.deepEqual(hits.wideAgain, hits.wide)
  console.log('PASS picking follows vertex-only changes', hits)
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  vite.kill()
}
