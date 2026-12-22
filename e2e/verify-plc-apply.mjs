// Exercise the PLC editor, including the worker acknowledgements and the watch
// table after the underlying program memory changes. Run with node e2e/verify-plc-apply.mjs [--prod | --native].
/* global console, localStorage, process, window */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { nativeExe, nativePlc } from '../scripts/lib/nativePaths.mjs'
import { openNative } from './_native-window.mjs'
import { spawnedPids } from './_procs.mjs'
import { chromium } from 'playwright'
import { showPlcEditor } from './_plc.mjs'
import { startServer } from './_server.mjs'

const source = `VAR_OUTPUT Count : DINT; Marker : DINT; END_VAR
VAR Stored : DINT; END_VAR
VAR RETAIN Saved : DINT; END_VAR
Count := Count + 1;
Marker := 1;`

const station = `PROGRAM Station
VAR Stored : DINT; END_VAR
VAR_OUTPUT Count : DINT; Marker : DINT; END_VAR
Count := Count + 1;
Marker := 1;
END_PROGRAM`

const ladder = `PROGRAM Main
VAR Enable : BOOL := TRUE; Stored : DINT; END_VAR
VAR_OUTPUT Pulse, Running : BOOL; END_VAR
LADDER
  |P Enable| (S Pulse);
  |Enable| (Running);
END_LADDER
END_PROGRAM`

const size = { width: 1280, height: 900 }
async function run(browser, url, threaded, nativePage) {
  const page = nativePage ?? await browser.newPage({ viewport: size })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    if (!nativePage) {
      await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
      await page.goto(url + (threaded ? '?hook&plcthread' : '?hook&plcthread=0'))
    }
    await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 90000 })
    await page.evaluate(program => {
      const { store } = window.__oip
      store.loadScene({ version: store.getState().scene.version, parts: [] })
      store.loadStProgram(program)
    }, source)
    await showPlcEditor(page)
    const editor = page.locator('.cm-content').first()
    const apply = page.getByTestId('st-apply')
    const reload = page.getByTestId('st-reload')
    const append = async text => {
      await editor.focus()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText(text)
    }
    const waitForScan = (marker, count, stored) => page.waitForFunction(({ marker, count, stored }) => {
      const w = window.__oip.controller.plcWatch
      return w?.Marker === marker && w.Count > count && w.Stored === stored
    }, { marker, count, stored }, { timeout: 30000 })
    await page.evaluate(() => window.__oip.controller.run())
    await waitForScan(1, 5, 0)
    assert.equal(await page.evaluate(() => window.__oip.sim.stepStats.plcThread === true), threaded)
    const verifyHost = async () => {
      if (!nativePage) return
      const stats = await page.evaluate(() => window.__oip.sim.stepStats)
      assert.ok(stats.nativePlcScans > 0, 'No native task releases')
      assert.equal(stats.nativePlcBodies, nativePlc ? stats.nativePlcScans : 0, 'Unexpected native PLC execution count')
    }
    await verifyHost()
    assert.equal(await apply.isVisible(), false)

    // A one-time write distinguishes a preserved value from a reset or a force.
    await page.evaluate(() => window.__oip.controller.writePlcValue('Stored', '4321'))
    await waitForScan(1, 5, 4321)
    await append('\nMarker := 2;')
    await apply.waitFor()
    const before = await page.evaluate(() => window.__oip.controller.plcWatch.Count)
    await apply.click()
    await waitForScan(2, before, 4321)
    await apply.waitFor({ state: 'hidden' })
    assert.equal(await reload.isDisabled(), true)

    const expectRefusal = async () => {
      await apply.click()
      await page.getByText('PLC changes could not be applied', { exact: true }).waitFor()
      const refusedAt = await page.evaluate(() => window.__oip.controller.plcWatch.Count)
      await waitForScan(2, refusedAt, 4321)
      assert.equal(await reload.isEnabled(), true)
      await page.evaluate(() => window.__oip.store.dismissSaveNotice())
    }

    // Refuse a compile error, then edit the malformed line back out.
    await append('\nMarker := ;')
    await expectRefusal()
    await editor.focus()
    await page.keyboard.press('Control+End')
    await page.keyboard.press('Shift+Home')
    await page.keyboard.press('Backspace')
    // Valid code with another input still needs an explicit restart.
    await editor.focus()
    await page.keyboard.press('Control+Home')
    await page.keyboard.insertText('VAR_INPUT Extra : BOOL; END_VAR\n')
    await append('\nMarker := 3;')
    await page.waitForFunction(() => window.__oip.store.getState().stProgram.includes('Marker := 3;'))
    await expectRefusal()
    await reload.click()
    await waitForScan(3, 0, 0)
    await page.evaluate(() => {
      const { controller } = window.__oip
      controller.writePlcValue('Stored', '4321')
      controller.writePlcValue('Saved', '57')
    })
    await waitForScan(3, 0, 4321)
    await page.waitForFunction(() => window.__oip.controller.plcWatch.Saved === 57)
    await append('\nMarker := 4;')
    await page.getByTestId('st-warm-download').click()
    await waitForScan(4, 0, 0)
    assert.equal(await page.evaluate(() => window.__oip.controller.plcWatch.Saved), 57)
    assert.equal(await page.evaluate(() => window.__oip.controller.programStatus.attached), true)
    await verifyHost()
    await page.evaluate(() => window.__oip.controller.stop())
    await page.evaluate(source => {
      window.__oip.store.loadStProgram(source)
      window.__oip.controller.run()
    }, ladder)
    const ladderState = (running, pulse, stored) => page.waitForFunction(({running, pulse, stored}) => {
      const watch = window.__oip.controller.plcWatch
      return watch?.['Main.Running'] === running && watch['Main.Pulse'] === pulse && watch['Main.Stored'] === stored
    }, {running, pulse, stored}, {timeout: 15000})
    await ladderState(true, true, 0)
    // If a high contact forgets its edge, it sets this latch again on the first scan.
    await page.evaluate(() => {
      window.__oip.controller.writePlcValue('Main.Pulse', 'FALSE')
      window.__oip.controller.writePlcValue('Main.Stored', '123')
    })
    await ladderState(true, false, 123)
    await page.evaluate(source => window.__oip.store.loadStProgram(source),
      ladder.replace('|Enable| (Running)', '|/Enable| (Running)'))
    await apply.click()
    await ladderState(false, false, 123)
    await verifyHost()
    await apply.waitFor({ state: 'hidden' })
    await page.evaluate(() => window.__oip.controller.stop())
    // Preserve the live instance as edits add and remove a string operation.
    await page.evaluate(source => {
      window.__oip.store.loadStProgram(source)
      window.__oip.controller.run()
    }, station)
    const stationState = (marker, stored, after) => page.waitForFunction(({ marker, stored, after }) => {
      const watch = window.__oip.controller.plcWatch
      return watch?.['Station.Marker'] === marker && watch['Station.Stored'] === stored &&
        watch['Station.Count'] > after
    }, { marker, stored, after }, { timeout: 15000 })
    await stationState(1, 0, 3)
    await page.evaluate(() => window.__oip.controller.writePlcValue('Station.Stored', '4321'))
    await stationState(1, 4321, 3)
    for (const [marker, statement] of [[2, 'Marker := 2;'],
      [3, "Marker := LEN('abc');"], [4, 'Marker := 4;']]) {
      const before = await page.evaluate(() => window.__oip.controller.plcWatch['Station.Count'])
      await page.evaluate(text => window.__oip.store.loadStProgram(text), station.replace('Marker := 1;', statement))
      await apply.click()
      await stationState(marker, 4321, before)
      await verifyHost()
      await apply.waitFor({ state: 'hidden' })
    }
    await page.evaluate(() => window.__oip.controller.stop())
    assert.deepEqual(errors, [])
    const host = nativePage ? 'the native desktop' : threaded ? 'the PLC worker' : 'the simulation worker'
    console.log('PASS  PLC edit, refusal, restart, ladder edges and live compiler changes on ' + host)
  } finally {
    if (!nativePage) await page.close()
  }
}

let browser, server, child
try {
  if (process.argv.includes('--native')) {
    const dir = resolve('e2e/out/native-apply')
    mkdirSync(dir, { recursive: true })
    server = await startServer({ production: true, distDir: join(dirname(nativeExe), 'dist') })
    const opened = await openNative({ dir, size, exe: nativeExe })
    ;({ browser, child } = opened)
    await run(browser, server.url, false, opened.page)
  } else {
    server = await startServer({ production: process.argv.includes('--prod'), distDir: process.env.OIP_FEEDBACK_DIST })
    browser = await chromium.launch({ headless: true, ...(process.env.OIP_BROWSER_CHANNEL ? { channel: process.env.OIP_BROWSER_CHANNEL } : {}) })
    await run(browser, server.url, false)
    await run(browser, server.url, true)
  }
} finally {
  await browser?.close()
  if (child && spawnedPids.has(child.pid)) child.kill()
  await server?.vite.kill()
}
