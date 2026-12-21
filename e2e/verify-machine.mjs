// Exercise the machine file through the editor, including two insertions into a working line.
// Run with node e2e/verify-machine.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const { port, vite } = await startServer()
let browser
try {
  browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })
  const page = await browser.newPage({ viewport: { width: 1380, height: 940 } })
  const errors = []
  page.on('pageerror', (e) => { errors.push(e.message); console.error(e.message) })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?hook`)
  const loaded = () => page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 120000 })
  await page.waitForFunction(() => !!window.__oip?.getPackage?.('oip.belt-conveyor'), null, { timeout: 120000 })
  await loaded()
  const tid = (name) => page.getByTestId(name)
  const dialog = tid('machine-dialog')
  async function ready(testId) {
    const error = dialog.locator('.props-error')
    await error.or(dialog.getByTestId(testId)).first().waitFor()
    if (await error.count()) throw Error(await error.first().innerText())
  }
  await page.evaluate(() => {
    const { store, getPackage } = window.__oip
    const belt = getPackage('oip.belt-conveyor')
    store.loadScene({ version: 4, packages: [belt], parts: [
      { id: 'station', name: 'Station', type: 'group', params: {}, position: [0, 1, 0], rotationY: 0, grouped: true },
      { id: 'belt', type: 'part', packageId: belt.id, position: [0, 1, 0], rotationY: 0, parent: 'station', params: { speed: 2, runTag: 'Motor', runningTag: 'Moving' } },
    ] })
    store.commitProgram('Prepare line', { source: '', controller: null })
    store.select('station')
  })
  await loaded()
  await page.keyboard.press('Control+Shift+P')
  await page.locator('.palette-input').fill('machine plc')
  await page.locator('.palette-label').filter({ hasText: 'Machine PLC' }).first().click()
  await ready('machine-source')
  assert.match(await tid('machine-source').inputValue(), /Motor : BOOL/)
  assert.match(await tid('machine-source').inputValue(), /Moving : BOOL/)
  await tid('machine-instance').fill('A')
  await tid('machine-source').fill('PROGRAM Station\nVAR_INPUT Go, Moving : BOOL; END_VAR\nVAR_OUTPUT Motor : BOOL; END_VAR\nMotor := Go;\nEND_PROGRAM')
  assert.deepEqual(await dialog.locator('.props-error').allTextContents(), [])
  await tid('machine-attach').click()
  await ready('machine-export')
  await ready('machine-from')
  const [machine] = await Promise.all([
    Promise.race([
      page.waitForEvent('download'),
      tid('save-notice').waitFor().then(async () => { throw new Error(await tid('save-notice').innerText()) }),
    ]),
    tid('machine-export').click(),
  ])
  assert.equal(machine.suggestedFilename(), 'A.oipmachine')
  const buffer = await readFile(await machine.path())
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    const { store } = window.__oip
    store.loadScene({ version: 4, parts: [] })
    store.commitProgram('Prepare line', { source: 'PROGRAM Line\nVAR_OUTPUT Send : BOOL; END_VAR\nSend := TRUE;\nEND_PROGRAM', controller: null })
  })
  for (const name of ['A', 'A_2']) {
    await tid('project-menu').click()
    await page.locator('[data-command="file.importMachine"]').click()
    await tid('machine-file').setInputFiles({ name: machine.suggestedFilename(), mimeType: 'application/zip', buffer })
    await ready('machine-export')
    await ready('machine-from')
    assert.match(await dialog.innerText(), new RegExp(name + '\\.Motor'))
    if (name === 'A') {
      await tid('machine-from').selectOption('Line.Send')
      await tid('machine-to').selectOption('A.Go')
      await tid('machine-connect').click()
      await page.waitForFunction(() => window.__oip.store.getState().controller.links?.length === 1)
    }
    await dialog.locator('.author-close').click()
    await dialog.waitFor({ state: 'hidden' })
    await loaded()
  }
  const wiring = await page.evaluate(() => {
    const { scene, controller } = window.__oip.store.getState()
    return {
      programs: controller.programs.map((p) => p.name),
      tags: scene.parts.filter((p) => p.type === 'part').map((p) => [p.params.runTag, p.params.runningTag]),
      links: controller.links,
    }
  })
  assert.deepEqual(wiring, {
    programs: ['Line', 'A', 'A_2'],
    tags: [['A.Motor', 'A.Moving'], ['A_2.Motor', 'A_2.Moving']],
    links: [{ from: 'Line.Send', to: 'A.Go' }],
  })
  await page.evaluate(() => window.__oip.store.revealPanel('tree'))
  await tid('tree-machine').filter({ hasText: 'A_2' }).click()
  await ready('machine-edit')
  assert.match(await dialog.innerText(), /A_2\.Moving/)
  await tid('machine-edit').click()
  await dialog.waitFor({ state: 'hidden' })
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => {
    const watch = window.__oip.controller.plcWatch
    return watch?.['Line.Send'] === true && watch['A.Go'] === true && watch['A_2.Go'] === false &&
      watch['A.Motor'] === true && watch['A_2.Motor'] === false && watch['A.Moving'] === true && watch['A_2.Moving'] === false
  }, null, { polling: 100, timeout: 45000 }).catch(async (error) => {
    console.error(await page.evaluate(() => {
      const { controller } = window.__oip
      const watch = controller.plcWatch
      const tags = ['Line.Send', 'A.Go', 'A.Motor', 'A.Moving', 'A_2.Go', 'A_2.Motor', 'A_2.Moving']
      return { status: controller.programStatus, values: tags.map((tag) => [tag, watch?.[tag]]) }
    }))
    throw error
  })
  assert.deepEqual(errors, [])
  console.log('PASS  Export, import twice, connect the first station and run independent motors')
} finally {
  await browser?.close()
  vite.kill()
}
