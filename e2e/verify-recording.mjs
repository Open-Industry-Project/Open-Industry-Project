// A/B the recorder on the same demo run. The short windows are diagnostic, not a CI speed floor.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const { port, vite } = await startServer()
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme: 'dark' })
  // Keep the in-memory recording across unrelated dev server edits.
  await page.routeWebSocket(url => url.hostname === 'localhost' && url.port === String(port) && url.searchParams.has('token'), () => {})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?scene=demo&hook`)
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 120000 })
  const settings = page.getByRole('button', { name: 'Recording settings' })
  const label = () => settings.locator('span').textContent()
  const search = async query => {
    await page.keyboard.press('Control+Shift+P')
    await page.locator('.palette-input').fill(query)
  }
  const command = async query => {
    await search(query)
    await page.keyboard.press('Enter')
    await page.locator('.palette').waitFor({ state: 'detached', timeout: 5000 })
  }
  await search('replay')
  const toggle = page.locator('.palette-item').first()
  assert.equal(await toggle.locator('.palette-label').innerText(), 'Toggle Replay')
  assert.equal(await toggle.locator('.palette-chord').innerText(), 'R')
  assert.ok(await toggle.isDisabled())
  assert.match(await toggle.getAttribute('title'), /automatic recording/)
  await page.keyboard.press('Escape')
  await command('Toggle Automatic Recording')
  assert.equal(await label(), 'Recording off')
  await command('Toggle Automatic Recording')
  assert.equal(await label(), 'Record')
  assert.equal(await settings.getAttribute('title'), 'Automatically record simulations for playback and inspection.')
  assert.equal(await page.locator('.rec-controls > button').count(), 1)
  await settings.click()
  const auto = page.getByRole('checkbox', { name: 'Automatically record simulations' })
  assert.ok(await auto.isChecked())
  const guide = page.locator('.rec-guide')
  assert.equal(await guide.getByRole('listitem').count(), 3)
  assert.match(await guide.innerText(), /Play[\s\S]*Replay[\s\S]*timeline[\s\S]*clears the previous recording/)
  if (process.argv.includes('--shots')) await page.locator('.rec-details:popover-open').screenshot({ path: 'e2e/_dbg-record-guide.png' })
  await auto.uncheck()
  assert.equal(await label(), 'Recording off')
  assert.equal(await page.locator('.rec-toggle, .rec-strip').count(), 0)
  await settings.click()
  await page.locator('.rec-details:popover-open').waitFor({ state: 'detached' })
  await page.evaluate(() => {
    const c = window.__oip.controller
    c.run()
  })
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 2, null, { timeout: 90000 })
  for (const enabled of [false, true, true, false]) {
    const result = await page.evaluate(async on => {
      const c = window.__oip.controller
      c.recording.enable(on)
      const start = performance.now()
      const sim = c.lastFrame.simTime
      let frames = 0
      while (performance.now() - start < 3200) {
        await new Promise(requestAnimationFrame)
        frames++
      }
      const elapsed = (performance.now() - start) / 1000
      return { fps: frames / elapsed, rate: (c.lastFrame.simTime - sim) / elapsed, bodies: c.lastFrame.count, ...c.recording.info() }
    }, enabled)
    assert.equal(await label(), enabled ? 'REC' : 'Recording off')
    if (enabled) {
      await page.keyboard.press('r')
      await page.locator('.rec-strip').waitFor()
      assert.equal(await page.evaluate(() => window.__oip.store.getState().paused), false)
      await page.keyboard.press('r')
      await page.locator('.rec-strip').waitFor({ state: 'detached' })
      await settings.click()
      await page.getByRole('dialog', { name: 'Recording settings' }).getByRole('button', { name: 'Replay' }).click()
      assert.ok(await page.locator('.rec-strip').isVisible())
      assert.equal(await page.locator('.rec-details:popover-open').count(), 0)
      assert.equal(await page.evaluate(() => window.__oip.store.getState().paused), false)
      await page.getByRole('button', { name: 'Close timeline' }).click()
    }
    console.log(result)
  }
  const seek = await page.evaluate(() => {
    const c = window.__oip.controller
    c.setPaused(true)
    const r = c.recording
    const h = r.history
    const start = performance.now()
    const sample = h.sample(h.start + 4.9)
    return { ms: performance.now() - start, count: sample?.frame.count, frames: h.count }
  })
  console.log('seek', seek)
  assert.ok(seek.frames > 1 && seek.count)
  await page.evaluate(() => window.__oip.store.revealPanel('events'))
  const click = name => page.getByRole('button', { name, exact: true }).click({ timeout: 5000 })
  const live = await page.evaluate(() => window.__oip.controller.lastFrame.simTime)
  assert.equal(await page.locator('.toolbar .rec-strip').count(), 0)
  await command('replay')
  const transportState = () => page.evaluate(() => {
    const { paused, timeScale, flowArrows } = window.__oip.store.getState()
    return { paused, timeScale, flowArrows }
  })
  const original = await transportState()
  const cursor = () => page.evaluate(() => window.__oip.controller.recording.time)
  const atBoundary = side => page.evaluate(side => {
    const r = window.__oip.controller.recording
    return !!r.preview && r.time === r.history[side]
  }, side)
  await page.keyboard.press('Home')
  assert.ok(await atBoundary('start'))
  await page.keyboard.press('End')
  assert.ok(await atBoundary('end'))
  await command('Replay: Jump to Start')
  assert.ok(await atBoundary('start'))
  await command('Replay: Jump to End')
  assert.ok(await atBoundary('end'))
  await search('history')
  for (const alias of ['history', 'recording', 'playback', 'replay']) {
    await page.locator('.palette-input').fill(alias)
    const labels = await page.locator('.palette-label').allTextContents()
    for (const name of ['Toggle Replay', 'Replay: Play / Pause', 'Replay: Next Sample', 'Replay: Previous Sample',
      'Replay: Slower', 'Replay: Faster', 'Replay: Jump to Start', 'Replay: Jump to End', 'Replay: Exit',
      'Save Recording', 'Save Recording Clip', 'Toggle Automatic Recording']) {
      assert.ok(labels.includes(name), alias + ' should find ' + name)
    }
  }
  await page.keyboard.press('Escape')
  await command('Replay: Exit')
  await page.locator('.rec-strip').waitFor({ state: 'detached' })
  await page.keyboard.press('r')
  const speed = page.getByRole('combobox', { name: 'Playback speed' })
  assert.match(await speed.getAttribute('title'), /\[ \/ \]/)
  await page.keyboard.press('[')
  assert.equal(await speed.inputValue(), '0.5')
  await page.keyboard.press(']')
  assert.equal(await speed.inputValue(), '1')
  await page.keyboard.down(',')
  const previous = await cursor()
  await page.keyboard.down(',')
  await page.keyboard.up(',')
  assert.ok(await cursor() < previous)
  await page.keyboard.press('.')
  assert.equal(await cursor(), previous)
  await page.keyboard.press('.')
  await page.keyboard.press('Space')
  await page.waitForFunction(() => window.__oip.controller.recording.playing)
  await page.keyboard.press('Space')
  assert.equal(await page.evaluate(() => window.__oip.controller.recording.playing), false)
  assert.deepEqual(await transportState(), original)
  await page.keyboard.press('Escape')
  await page.locator('.rec-strip').waitFor({ state: 'detached' })
  assert.deepEqual(await transportState(), original)
  await page.keyboard.press('.')
  assert.equal((await transportState()).flowArrows, !original.flowArrows)
  await page.keyboard.press('.')
  await click('Replay')
  const idleStripHeight = await page.locator('.rec-strip').evaluate(el => el.getBoundingClientRect().height)
  await click('Play recording')
  await page.waitForFunction(() => {
    const r = window.__oip.controller.recording
    return r.preview && r.time > r.history.start + 0.1
  })
  await click('Pause recording playback')
  const slider = page.getByRole('slider', { name: 'Recording time' })
  const midpoint = await slider.evaluate(el => (Number(el.min) + Number(el.max)) / 2)
  await slider.click()
  await page.waitForFunction(t => Math.abs(window.__oip.controller.recording.time - t) < 0.05, midpoint)
  await page.evaluate(() => window.__oip.store.revealPanel('problems'))
  assert.ok(await page.locator('.rec-strip[data-review=true]').isVisible())
  for (const width of [1400, 1366, 1280, 1152, 1024, 960, 390]) {
    await page.setViewportSize({ width, height: 800 })
    await page.waitForFunction(w => innerWidth === w, width)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const bounds = await page.evaluate(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect()
      const leftGap = box('.toolbar-run').left - box('.toolbar-left').right
      const rightGap = box('.toolbar-right').left - box('.toolbar-run').right
      return { leftGap, rightGap, right: box('.toolbar-right').right, strip: box('.rec-strip').bottom, stripHeight: box('.rec-strip').height, viewport: box('.viewport').top }
    })
    console.log(width, bounds)
    assert.ok(bounds.leftGap >= 0 && bounds.rightGap >= 0)
    if (width > 880) assert.equal(bounds.stripHeight, idleStripHeight, `strip height changed at ${width}px`)
    if (process.argv.includes('--shots') && [1280, 1366, 1152].includes(width)) {
      await page.locator('.toolbar').screenshot({ path: 'e2e/_dbg-toolbar-' + width + '.png' })
    }
    assert.ok(bounds.right <= width + 1 && bounds.strip <= bounds.viewport + 1)
  }
  await page.setViewportSize({ width: 1400, height: 900 })
  const before = await cursor()
  await click('Next sample')
  assert.ok(await cursor() > before)
  await click('Previous sample')
  await click('Return to live')
  assert.equal(await page.evaluate(() => window.__oip.controller.lastFrame.simTime), live)
  await page.locator('.run-button.pause').click()
  await page.locator('.rec-strip').waitFor({ state: 'detached' })
  await page.locator('.run-button.pause').click()
  assert.ok(await page.evaluate(() => window.__oip.store.getState().paused))
  assert.equal(await page.locator('.rec-strip').count(), 0)
  await page.evaluate(() => window.__oip.controller.stop())
  await click('Replay')
  await click('Previous sample')
  await click('Close timeline')
  const saved = page.waitForEvent('download')
  await command('Save Recording')
  assert.equal((await saved).suggestedFilename(), 'run.oiprec')
  await command('Save Recording Clip')
  const clipForm = page.locator('.rec-details:popover-open form')
  await clipForm.waitFor()
  assert.equal(await clipForm.locator('input').count(), 2)
  await page.keyboard.press('Escape')
  await clipForm.waitFor({ state: 'detached' })
  await click('Recording settings')
  await page.setViewportSize({ width: 390, height: 600 })
  const details = page.getByRole('dialog', { name: 'Recording settings' })
  await details.getByRole('button', { name: 'Save recording' }).scrollIntoViewIfNeeded()
  assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight))
  await page.setViewportSize({ width: 1400, height: 900 })
  const full = page.waitForEvent('download')
  await click('Save recording')
  assert.equal((await full).suggestedFilename(), 'run.oiprec')
  await click('Save clip')
  const download = page.waitForEvent('download')
  await click('Save clip')
  const file = await download
  assert.equal(file.suggestedFilename(), 'run.oiprec')
  const bytes = await (await import('node:fs/promises')).readFile(await file.path())
  const end = bytes.indexOf(10)
  const manifest = JSON.parse(bytes.subarray(0, end))
  assert.equal(manifest.times.length, seek.frames)
  await page.keyboard.press('Escape')
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/read-recording.mjs', await file.path(), '1'])
  const rows = stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows[0].frames, seek.frames)
  assert.deepEqual(rows.slice(1).map(row => row.time), manifest.times)
  assert.equal(manifest.lengths.reduce((sum, length) => sum + length, 0), bytes.length - end - 1)
  await page.evaluate(() => {
    const c = window.__oip.controller
    c.recording.enable(true)
    c.run()
  })
  await page.waitForFunction(() => window.__oip.controller.recording.history.count > 2)
  assert.ok(await page.evaluate(() => window.__oip.controller.recording.history.start < 1))
  assert.equal(await label(), 'REC')
  const top = await page.locator('.viewport').evaluate(el => el.getBoundingClientRect().top)
  await page.locator('.run-button.pause').click()
  assert.equal(await page.locator('.rec-strip').count(), 0)
  assert.deepEqual(await page.locator('.rec-controls > button span').allTextContents(), ['Replay'])
  assert.equal(await page.locator('.viewport').evaluate(el => el.getBoundingClientRect().top), top)
  await click('Replay')
  for (const width of [960, 768, 561]) {
    await page.setViewportSize({ width, height: 800 })
    const close = await page.getByRole('button', { name: 'Close timeline' }).boundingBox()
    const track = await page.locator('.rec-track').boundingBox()
    assert.ok(close.x + close.width <= width && Math.abs(close.y - track.y) < 12, `timeline at ${width}px`)
  }
  await click('Close timeline')
  await page.evaluate(() => window.__oip.controller.stop())
  assert.deepEqual(errors, [])
  console.log('Manual pause leaves the timeline closed and Resume dismisses replay')
  console.log('Recording playback, export and restart passed')
} finally {
  await browser.close()
  vite.kill()
}
