// Join two independently packaged machines in the real editor and inspect the running PLCs.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { fileURLToPath } from 'node:url'
import { startServer } from './_server.mjs'

const { port, vite } = await startServer()
let browser
try {
  browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } })
  const errors = []
  page.on('pageerror', (e) => { errors.push(e.message); console.error(e.stack) })
  page.on('console', (e) => { if (e.type() === 'error') console.error(e.text().slice(0, 600)) })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?hook`)
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 120000 })
  const tid = (name) => page.getByTestId(name)
  const dialog = tid('machine-dialog')
  const close = async () => {
    await dialog.locator('.author-close').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const ready = async (id) => {
    await page.waitForFunction((name) => document.querySelector('[data-testid="machine-dialog"] [role="alert"]') ||
      document.querySelector('[data-testid="' + name + '"]'), id, { polling: 100 })
    const alert = dialog.getByRole('alert')
    if (await alert.count()) throw new Error(await alert.innerText())
  }
  await page.evaluate(() => {
    const { store } = window.__oip
    store.loadScene({ version: 4, parts: [] })
    store.commitProgram('Prepare line', { source: '', scanMs: 10, controller: null })
    store.revealPanel('tree')
  })
  for (const name of ['Receiver', 'Feeder']) {
    await tid('project-menu').click()
    await page.locator('[data-command="file.importMachine"]').click()
    await tid('machine-file').setInputFiles(fileURLToPath(new URL('../examples/machines/' + name + '.oipmachine', import.meta.url)))
    await ready('machine-port-select')
    await ready('machine-from')
    assert.match(await dialog.innerText(), /material-transfer/)
    if (name === 'Receiver') await close()
  }
  const join = async (tryOverride = false) => {
    await tid('machine-join-open').click()
    await ready('machine-join-preview')
    assert.equal(await tid('machine-join-map').count(), 4)
    assert.ok(await tid('machine-join-physical').isChecked())
    assert.ok(await tid('machine-join-logical').isChecked())
    assert.equal(await tid('machine-port-issues').count(), 0, await dialog.innerText())
    if (tryOverride) {
      await tid('machine-join-apply').scrollIntoViewIfNeeded()
      if (process.env.OIP_MACHINE_UI_SHOT) await dialog.screenshot({ path: process.env.OIP_MACHINE_UI_SHOT })
      const first = tid('machine-join-map').first()
      const original = await first.inputValue()
      await first.selectOption(original === 'Feeder.ProductAvailable' ? 'Feeder.TransferRequest' : 'Feeder.ProductAvailable')
      assert.ok(await tid('machine-join-apply').isDisabled())
      assert.match(await tid('machine-port-issues').innerText(), /matching material-transfer/)
      await first.selectOption(original)
    }
    await tid('machine-join-apply').click()
    await ready('machine-disconnect')
    await page.waitForFunction(() => window.__oip.store.getState().controller.links?.length === 4)
  }
  await tid('machine-port-add').click()
  await tid('machine-port-name').fill('LineControl')
  await tid('machine-port-physical').uncheck()
  await tid('machine-port-logical').check()
  await tid('machine-port-signal').fill('Waiting')
  await tid('machine-port-variable').selectOption('Waiting')
  await tid('machine-port-save').click()
  await ready('machine-join-open')
  assert.equal(await tid('machine-port-select').inputValue(), 'LineControl')
  await tid('machine-port-remove').click()
  await ready('machine-from')
  await tid('machine-port-edit').click()
  await tid('machine-port-name').fill('Dispatch')
  await tid('machine-port-save').click()
  await ready('machine-join-open')
  assert.equal(await tid('machine-port-select').inputValue(), 'Dispatch')
  await join(true)
  await tid('machine-disconnect').click()
  await tid('machine-disconnect').waitFor({ state: 'hidden' })
  await ready('machine-from')
  await join()
  await close()
  await page.waitForFunction(() => !window.__oip.assetsBusy())
  await tid('machine-port-marker').filter({ hasText: 'Dispatch' }).waitFor({ state: 'visible' })
  await page.evaluate(() => window.__oip.controller.run())
  await tid('tree-machine').filter({ hasText: 'Feeder' }).click()
  await ready('machine-live-value')
  assert.equal(await tid('machine-live-value').count(), 4)
  assert.equal(await tid('machine-port-edit').count(), 0)
  assert.equal(await tid('machine-disconnect').count(), 0)
  await page.waitForFunction(() => document.querySelector('[data-testid="machine-live-value"][data-high="true"]'), null, { timeout: 60000 })
  await page.waitForFunction(() => window.__oip?.controller?.plcWatch?.['Receiver.Discharged'] >= 1, null, { polling: 100, timeout: 45000 }).catch(async (e) => {
    console.log(await page.evaluate(() => {
      const c = window.__oip?.controller
      return [location.href, document.title, c?.programStatus, c?.lastFrame?.simTime, c?.plcWatch?.['Feeder.Released'], c?.plcWatch?.['Receiver.Discharged']]
    }))
    throw e
  })
  await close()
  await page.evaluate(() => window.__oip.controller.stop())
  const refusal = await page.evaluate(() => {
    const { store, controller } = window.__oip
    const { scene, controller: table } = store.getState()
    const anchor = table.programs.find((p) => p.name === 'Receiver').ports[0].physical.anchor
    const parts = scene.parts.map((p) => p.id === anchor
      ? { ...p, position: [p.position[0] + 1, p.position[1], p.position[2]] } : p)
    store.commit('Displace receiver', { ...scene, parts })
    controller.run()
    const { running, saveNotice } = store.getState()
    store.undo()
    return { running, message: saveNotice?.message }
  })
  assert.equal(refusal.running, false)
  assert.match(refusal.message, /out of alignment/i)
  assert.deepEqual(errors, [])
  console.log('PASS  Edited a port, aligned, wired, disconnected, reconnected and observed live carton transfer.')
} finally {
  await browser?.close()
  vite.kill()
}
