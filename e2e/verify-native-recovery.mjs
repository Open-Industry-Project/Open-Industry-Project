// Take the GPU away from the staged editor, open a panel in its own window and stop the page.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import sharp from 'sharp'
import { chromium } from 'playwright'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { barePage, clientShot, openNative } from './_native-window.mjs'
import { showPlcEditor } from './_plc.mjs'
import { spawnedPids } from './_procs.mjs'
import { startServer } from './_server.mjs'
import { look, pose, settle } from './probes/floor-scenes.mjs'
import { clickAt, nativeInput } from './probes/native-input.mjs'

const dir = resolve(process.env.OIP_NATIVE_RESULTS ?? 'e2e/out/native-recovery')
mkdirSync(dir, { recursive: true })

async function capture(page, name) {
  await settle(page)
  const scene = await page.evaluate(async () => {
    const host = window.__oipNative
    await host.idle()
    const { view, store } = window.__oip
    const response = await fetch('/__native/' + host.token + '/capture', { method: 'POST' })
    if (!response.ok) throw Error(await response.text())
    const { backend, textures, sceneDraws, drawCalls } = view.getStats()
    if (backend !== 'Native' || !drawCalls || !textures || !sceneDraws) throw Error('No resident native scene')
    return { camera: view.cameraPose(), textures, ids: store.getState().scene.parts.map(p => p.id) }
  })
  const path = join(dir, name + '.png')
  copyFileSync(join(dir, 'viewport.png'), path)
  const { data, info } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  let min = 255, max = 0
  for (let i = 0; i < data.length; i += 3) {
    min = Math.min(min, data[i])
    max = Math.max(max, data[i])
  }
  assert.ok(info.width > 100 && info.height > 100 && max - min > 100, 'Missing or blank native image')
  return { scene, width: info.width, height: info.height, data }
}

/** The window without the viewport, which is all that Chromium draws. */
async function editorLayer(page, child, name) {
  const path = join(dir, name + '.png')
  clientShot(child, path)
  const hole = await page.evaluate(() => {
    const { left, top, right, bottom } = window.__oip.view.session.canvas.getBoundingClientRect()
    return [left, top, right, bottom].map(n => Math.round(n * devicePixelRatio))
  })
  const { data, info } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const pixels = []
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    if (x >= hole[0] && x < hole[2] && y >= hole[1] && y < hole[3]) continue
    const i = 3 * (y * info.width + x)
    pixels.push(data[i], data[i + 1], data[i + 2])
  }
  assert.ok(pixels.length > 100000 && new Set(pixels).size > 50, 'Missing or blank editor in the window')
  return pixels
}

async function recover(page, child) {
  await settle(page)
  await look(page, pose([3, 5, 8, 0, .5, 0]))
  const findTarget = () => page.evaluate(() => {
    const { store, view } = window.__oip
    const parts = new Map(store.getState().scene.parts.map(p => [p.id, p]))
    const canvas = view.session.canvas
    const rect = canvas.getBoundingClientRect()
    for (let row = 3; row <= 9; row++) for (let col = 1; col < 12; col++) {
      const x = Math.round(rect.x + rect.width * col / 12)
      const y = Math.round(rect.y + rect.height * row / 12)
      if (document.elementFromPoint(x, y) !== canvas) continue
      const id = view.pickPart(x, y)
      if (!id || !parts.has(id)) continue
      const owners = []
      let part = parts.get(id)
      while (part && !part.locked && !owners.includes(part.id)) {
        owners.push(part.id)
        part = parts.get(part.parent)
      }
      if (!part && owners.length) return { x, y, id, owners }
    }
    return { picks: window.__oipNative.picks }
  })
  const before = await capture(page, 'before')
  const editor = await editorLayer(page, child, 'window-before')
  const original = await findTarget()
  assert.ok(original.id, 'No selectable part before recovery ' + JSON.stringify(original))
  const serial = await page.evaluate(async () => {
    const host = window.__oipNative
    const serial = host.devices
    performance.clearResourceTimings()
    await host.loseDevice()
    return serial
  })
  await page.waitForFunction(n => {
    const host = window.__oipNative
    return host.devices > n && typeof host.idle === 'function' && !window.__oip.assetsBusy() &&
      window.__oip.view.getStats().drawCalls > 0
  }, serial, { timeout: 90000 })
  const after = await capture(page, 'recovered')
  const again = await editorLayer(page, child, 'window-recovered')
  const same = again.filter((value, i) => Math.abs(value - editor[i]) < 5).length / editor.length
  assert.ok(again.length === editor.length && same > .98, 'The editor over the viewport did not come back: ' + same)
  // A browser fallback can restore the same pixels. Check the native path too.
  const images = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter(r => r.responseStatus === 200 && r.name.includes('/texture/'))
    .map(r => r.name.split('/texture/')[1]))
  const sheets = images.filter(path => path.includes('/t/models/building/lightmaps/walls-'))
  assert.equal(new Set(sheets).size, 4, 'Each wall needs its own baked lightmap')
  assert.equal(sheets.length, 4, 'Decode each sheet once for all its tiles')
  assert.ok(images.some(path => path.includes('/c/models/building/textures/')), 'No native building textures')
  assert.ok(images.some(path => path.includes('/r/')), 'No native roughness uploads')
  assert.equal(await page.evaluate(() => window.__oipNative.devices), serial + 1)
  assert.deepEqual(after.scene, before.scene, 'Device recovery changed scene or camera')
  assert.equal(after.width, before.width)
  assert.equal(after.height, before.height)
  let sum = 0
  for (let i = 0; i < before.data.length; ++i) sum += Math.abs(before.data[i] - after.data[i])
  const mean = sum / before.data.length
  // A fresh upload can batch rows differently. Compare every output pixel.
  assert.equal(mean, 0, 'Recovered image changed by ' + mean + ' levels per channel')

  const target = await findTarget()
  assert.deepEqual(target, original, 'Native pick changed after device recovery')
  await page.mouse.click(target.x, target.y)
  await page.waitForFunction(ids => window.__oip.store.getState().selectedIds.some(id => ids.includes(id)), target.owners)
  await page.evaluate(() => window.__oipNative.idle())
  console.log('PASS native GPU recovery, scene, editor, pixel comparison and selection',
    { mean, editor: same, selected: target.id, nativeImages: images.length, wallSheets: sheets.length })
}

async function popout(session) {
  let { page } = session
  await showPlcEditor(page, { timeout: 90000 })
  // Keep the exact reference returned to the editor by the real window.open call.
  await page.evaluate(() => {
    const original = window.open
    Object.defineProperty(window, 'open', { configurable: true, writable: true, value(...args) {
      Object.defineProperty(window, 'open', { configurable: true, writable: true, value: original })
      const popup = Reflect.apply(original, window, args)
      window.plcPopup = popup
      return popup
    } })
  })
  let button = page.getByTestId('plc-window')
  // Playwright pauses new targets at startup. This can suspend the opener
  // inside window.open. Exercise the OS input path while the debugger is
  // detached, then inspect both live documents.
  await button.waitFor()
  const point = await button.evaluate(el => {
    const r = el.getBoundingClientRect()
    return { x: Math.round((r.x + r.width / 2) * devicePixelRatio),
      y: Math.round((r.y + r.height / 2) * devicePixelRatio) }
  })
  await session.browser.close()
  const input = nativeInput(session.child)
  await input.send(clickAt(point))
  input.close()
  const deadline = performance.now() + 10000
  for (;;) {
    const targets = await fetch(session.endpoint + '/json/list').then(r => r.json())
    if (targets.some(t => t.type === 'page' && t.url === 'about:blank')) break
    if (performance.now() >= deadline) throw Error('No detached panel window')
    await delay(50)
  }
  session.browser = await chromium.connectOverCDP(session.endpoint)
  page = session.browser.contexts()[0].pages().find(p => p.url().includes('/app/'))
  button = page.getByTestId('plc-window')
  await page.waitForFunction(() => window.plcPopup !== undefined)
  assert.ok(await page.evaluate(() => !!window.plcPopup && !window.plcPopup.closed), 'Native editor blocked the PLC popup')
  await page.waitForFunction(() => {
    const doc = window.plcPopup.document
    return doc.querySelector('[data-testid="plc-window"][aria-pressed="true"]') &&
      [...doc.querySelectorAll('.cm-content, [data-testid="ladder-view"], .diagram-root')].some(node =>
        node.getBoundingClientRect().height > 0)
  }, null, { timeout: 15000 }).catch(async error => {
    console.error(await page.evaluate(() => {
      const win = window.plcPopup
      return { closed: win.closed, location: win.location?.href, body: win.document?.body?.innerText.slice(0, 200),
        button: win.document?.querySelector('[data-testid="plc-window"]')?.outerHTML.slice(0, 240),
        pane: win.document?.querySelector('.cm-content')?.getBoundingClientRect().toJSON(),
        dock: !!document.querySelector('[data-testid="plc-header"]') }
    }))
    throw error
  })
  const state = await page.evaluate(() => {
    const popup = window.plcPopup
    return { url: popup.location.href, opener: popup.opener === window,
      isolated: popup.crossOriginIsolated && window.crossOriginIsolated,
      inheritedHost: !!popup.__oipNative, ownHeader: !!document.querySelector('[data-testid="plc-header"]') }
  })
  assert.deepEqual(state, { url: 'about:blank', opener: true, isolated: true, inheritedHost: false, ownHeader: false })
  await page.evaluate(() => window.plcPopup.document.querySelector('[data-testid="plc-window"]').click())
  await page.waitForFunction(() => window.plcPopup.closed)
  await button.waitFor({ state: 'visible' })
  assert.equal(await button.getAttribute('aria-pressed'), 'false')
  await settle(page)
  await page.evaluate(() => window.__oipNative.idle())
  console.log('PASS native PLC panel pop-out, isolation and return to dock')
}

/** The editor once it is loaded, through whichever page process runs it. */
async function loaded(endpoint) {
  const deadline = performance.now() + 60000
  for (;;) {
    const page = await barePage(endpoint)
    try {
      // A page that was stopped does not answer.
      const ready = await Promise.race([delay(2000), page.evaluate(
        '!!window.__oip?.controller && !window.__oip.assetsBusy() && window.__oip.view.getStats().drawCalls > 0')])
      if (ready) return page
    } catch { /* the document was replaced under the question */ }
    page.close()
    if (performance.now() > deadline) throw Error('The editor did not come back')
    await delay(200)
  }
}

async function crash({ browser, child, endpoint }) {
  await browser.close()
  let page = await loaded(endpoint)
  const read = `(() => {
    const { scene, stProgram } = window.__oip.store.getState()
    return { parts: scene.parts.map(p => p.id), program: stProgram }
  })()`
  await page.evaluate(`(async () => {
    const { store, savedProject } = window.__oip
    store.commitProgram('Edit', { source: store.getState().stProgram + '\\n(* before the crash *)\\n' })
    for (let i = 0; i < 100 && !(await savedProject())?.includes('before the crash'); i++) await new Promise(done => setTimeout(done, 100))
    window.beforeCrash = true
  })()`)
  const before = await page.evaluate(read)
  assert.match(before.program, /before the crash/)
  void page.send('Page.crash')
  await delay(500)
  page.close()
  page = await loaded(endpoint)
  assert.equal(await page.evaluate('window.beforeCrash === undefined'), true, 'The page never stopped')
  assert.deepEqual(await page.evaluate(read), before, 'The project changed with the crash')
  // The window can keep the picture of the page that stopped, so look for something that only this one shows.
  await page.evaluate(`new Promise(done => {
    const cover = document.createElement('div')
    cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgb(20,180,60)'
    document.body.append(cover)
    requestAnimationFrame(() => requestAnimationFrame(done))
  })`)
  const shot = join(dir, 'reloaded.png')
  for (let i = 0; ; i++) {
    clientShot(child, shot)
    // Given the path, sharp would remember the first picture.
    const { channels } = await sharp(readFileSync(shot)).stats()
    if ([20, 180, 60].every((want, c) => Math.max(channels[c].max - want, want - channels[c].min) < 5)) break
    assert.ok(i < 5, 'The window does not show the page that came back')
  }
  // A page that stops again at once would do so forever.
  const closed = once(child, 'exit', { signal: AbortSignal.timeout(30000) })
  void page.send('Page.crash')
  const [code] = await closed
  page.close()
  assert.equal(code, 1)
  assert.match(readFileSync(join(dir, 'error-' + child.pid), 'utf8'), /The editor page stopped/)
  console.log('PASS native page crash, reload with the work, and an end to a second one')
}

const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
try {
  const session = await openNative({ dir, size: { width: 1440, height: 960 }, exe })
  const { child, page } = session
  try {
    await recover(page, child)
    await popout(session)
    await crash(session)
  } finally {
    await session.browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
} finally {
  await vite.kill()
}
