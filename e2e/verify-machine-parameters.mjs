// Expose settings on a conveyor, take the machine through its archive and configure one copy.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const { port, vite } = await startServer()
let browser
try {
  browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })
  const page = await browser.newPage({ viewport: { width: 1504, height: 960 } })
  // This gate spans several dialogs. Keep unrelated live edits from resetting them.
  await page.routeWebSocket(url => url.hostname === 'localhost' && url.port === String(port) && url.searchParams.has('token'), () => {})
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto('http://localhost:' + port + '/app/?hook', { timeout: 120000 })
  const loaded = () => page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 90000 })
  await page.waitForFunction(() => window.__oip?.getPackage?.('oip.belt-conveyor') && window.__oip.getPackage('oip.diffuse-sensor'), null, { timeout: 90000 })
  await loaded()
  const tid = id => page.getByTestId(id)
  const dialog = tid('machine-dialog')
  const ready = async id => {
    await dialog.getByRole('alert').or(tid(id)).first().waitFor()
    if (await dialog.getByRole('alert').count()) throw Error(await dialog.getByRole('alert').first().innerText())
  }
  const close = async () => {
    await dialog.locator('.author-close').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  await page.evaluate(() => {
    const { store, getPackage } = window.__oip
    const belt = getPackage('oip.belt-conveyor')
    const eye = getPackage('oip.diffuse-sensor')
    store.loadScene({ version: 4, packages: [belt, eye], parts: [
      { id: 'station', type: 'group', name: 'Station', params: {}, position: [0, 1, 0], rotationY: 0, grouped: true },
      { id: 'belt', type: 'part', packageId: belt.id, position: [0, 1, 0], rotationY: 0, parent: 'station',
        params: { segments: [[3, 0]], speed: 2, runTag: 'Motor', runningTag: 'Moving' } },
      { id: 'eye', type: 'part', packageId: eye.id, position: [2.35, 1, 0.85], rotationY: Math.PI, parent: 'station',
        params: { tag: 'Detected' } },
    ] })
    store.commitProgram('Prepare line', { source: '', controller: null })
    store.select('station')
  })
  await loaded()
  await page.keyboard.press('Control+Shift+P')
  await page.locator('.palette-input').fill('machine plc')
  await page.locator('.palette-label').filter({ hasText: 'Machine PLC' }).first().click()
  await ready('machine-source')
  await tid('machine-instance').fill('A')
  const code = 'PROGRAM Station\nVAR_INPUT AutoFeed, Moving, Detected : BOOL; Rate : REAL; END_VAR\nVAR_OUTPUT Motor : BOOL; END_VAR\nMotor := AutoFeed AND Rate > 0.0;\nEND_PROGRAM'
  await tid('machine-source').fill(code)
  assert.deepEqual(await dialog.locator('.props-error').allTextContents(), [])
  await tid('machine-attach').click()
  await ready('machine-port-add')
  await tid('machine-port-add').click()
  await tid('machine-port-name').fill('Outfeed')
  await tid('machine-port-position-X').fill('3.085')
  await tid('machine-port-save').click()
  await ready('machine-port-edit')

  const begin = async (target, name) => {
    await tid('machine-parameter-add').click()
    await ready('machine-parameter-target')
    await tid('machine-parameter-target').selectOption(target)
    await tid('machine-parameter-name').fill(name)
  }
  const append = async target => {
    await tid('machine-parameter-add-target').click()
    await tid('machine-parameter-target').last().selectOption(target)
  }
  const save = async () => {
    await tid('machine-parameter-save').click()
    await ready('machine-parameter-add')
  }
  const row = name => dialog.locator('[data-testid="machine-parameter-row"][data-name="' + name + '"]')
  await begin('part:belt:speed', 'Belt speed')
  await tid('machine-parameter-min').fill('0.25')
  await tid('machine-parameter-max').fill('2.5')
  await append('plc:Rate')
  await save()
  await begin('part:belt:segments:0:0', 'Length')
  await tid('machine-parameter-min').fill('2')
  await tid('machine-parameter-max').fill('6')
  await tid('machine-parameter-unit').fill('m')
  await append('position:eye:x')
  await append('port:Outfeed:x')
  assert.deepEqual(await tid('machine-parameter-scale').evaluateAll(fields => fields.map(f => f.valueAsNumber)), [1, 1])
  await save()
  await begin('plc:AutoFeed', 'Automatic')
  await tid('machine-parameter-default').check()
  await save()
  await row('Automatic').getByTestId('machine-parameter-edit').click()
  await tid('machine-parameter-name').fill('Automatic feed')
  await save()
  await begin('part:belt:beltTexture', 'Surface')
  await tid('machine-parameter-default').selectOption('alternate')
  await save()
  await row('Surface').getByTestId('machine-parameter-remove').click()
  await row('Surface').waitFor({ state: 'hidden' })
  await ready('machine-from')
  await tid('machine-from').selectOption('A.Motor')
  assert.equal(await tid('machine-to').locator('option[value="A.AutoFeed"]').count(), 0)
  console.log('PASS  Created and edited machine parameters with equipment, PLC, position and port targets')

  const [archive] = await Promise.all([
    Promise.race([
      page.waitForEvent('download', { timeout: 90000 }),
      tid('save-notice').waitFor({ timeout: 90000 }).then(async () => { throw new Error(await tid('save-notice').innerText()) }),
    ]),
    tid('machine-export').click(),
  ])
  const buffer = await readFile(await archive.path())
  await close()
  await tid('project-menu').click()
  await page.locator('[data-command="file.importMachine"]').click()
  await tid('machine-file').setInputFiles({ name: archive.suggestedFilename(), mimeType: 'application/zip', buffer })
  await ready('machine-parameter-row')
  assert.equal(await tid('machine-parameter-row').count(), 3)
  await close()
  await loaded()
  const field = name => tid('machine-settings').locator('[data-name="' + name + '"]').getByTestId('machine-setting-value')
  const apply = async (name, value) => {
    await tid('machine-settings-apply').click()
    await page.waitForFunction(([name, value]) => {
      const { controller, selectedIds } = window.__oip.store.getState()
      const machine = controller.programs.find(p => p.machineRoot === selectedIds[0])
      return machine?.parameters?.find(p => p.name === name)?.value === value ||
        !!document.querySelector('[data-testid="machine-settings"] [role="alert"]')
    }, [name, value])
    assert.deepEqual(await tid('machine-settings').getByRole('alert').allTextContents(), [])
  }
  const snapshot = () => page.evaluate(() => {
    const { controller, scene } = window.__oip.store.getState()
    return controller.programs.filter(p => p.machineRoot).map(p => {
      const root = scene.parts.find(q => q.id === p.machineRoot)
      const child = id => scene.parts.find(q => q.parent === root.id && q.packageId === id)
      const belt = child('oip.belt-conveyor')
      const eye = child('oip.diffuse-sensor')
      return [p.name, belt.params.speed, belt.params.segments[0][0], Number((eye.position[0] - root.position[0]).toFixed(5)),
        Number(p.ports[0].physical.position[0].toFixed(5)), p.parameters.find(q => q.name === 'Automatic feed').value]
    })
  })
  const before = [['A', 2, 3, 2.35, 3.085, true], ['A_2', 2, 3, 2.35, 3.085, true]]
  const configured = [before[0], ['A_2', 1.25, 4, 3.35, 4.085, false]]
  assert.deepEqual(await snapshot(), before)
  await field('Belt speed').fill('3')
  assert.equal(await field('Belt speed').evaluate(el => el.validity.rangeOverflow), true)
  await field('Belt speed').fill('1.25')
  await field('Length').fill('4')
  await field('Automatic feed').uncheck()
  await apply('Belt speed', 1.25)
  assert.deepEqual(await snapshot(), configured)
  await page.evaluate(() => window.__oip.store.undo())
  assert.deepEqual(await snapshot(), before)
  await page.evaluate(() => window.__oip.store.redo())
  assert.deepEqual(await snapshot(), configured)
  await tid('machine-settings-reset').click()
  await apply('Belt speed', 2)
  assert.deepEqual(await snapshot(), before)
  await page.evaluate(() => window.__oip.store.undo())
  assert.deepEqual(await snapshot(), configured)
  await loaded()
  await field('Belt speed').fill('1.75')
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => {
    const w = window.__oip.controller.plcWatch
    return w?.['A.Motor'] === true && w['A.Rate'] === 2 && w['A.Moving'] === true &&
      w['A_2.Motor'] === false && w['A_2.Rate'] === 1.25 && w['A_2.Moving'] === false
  })
  assert.equal(await field('Belt speed').isDisabled(), true)
  assert.equal(await field('Belt speed').inputValue(), '1.25')
  await page.evaluate(() => window.__oip.controller.stop())
  assert.deepEqual(await snapshot(), configured)
  assert.deepEqual(errors, [])
  console.log('PASS  Imported a second copy, changed only its settings, undid and redid the edit, and ran both PLCs')

  // No part tags address these banks. Author a direct link and a port connection in the dialog.
  await page.evaluate(async () => {
    const { networkArrays } = await import('/src/sim/fixtures/networkArrays.ts')
    const project = networkArrays()
    delete project.controller.links
    delete project.controller.programs[0].parameters
    project.controller.programs[1].ports = [{ name: 'In', signals: [{ name: 'Data', variable: 'Rx[65535]' }] }]
    const { store } = window.__oip
    store.loadProject(project)
    store.select('cellWest')
  })
  await loaded()
  await tid('machine-settings-edit').click()
  await ready('machine-from')
  await begin('plc:Rx[-1]', 'Offset')
  const index = tid('machine-parameter-target-index')
  assert.equal(await tid('machine-parameter-target').locator('option[value^="plc:"]').count(), 1)
  assert.equal(await index.inputValue(), '-1')
  await index.fill('65537')
  assert.equal(await index.evaluate(el => el.validity.rangeOverflow), true)
  await tid('machine-parameter-save').click()
  assert.equal(await page.evaluate(() => window.__oip.store.getState().controller.programs[0].parameters?.length ?? 0), 0)
  await index.fill('65536')
  await tid('machine-parameter-default').fill('4')
  await save()
  await row('Offset').getByTestId('machine-parameter-edit').click()
  assert.equal(await index.inputValue(), '65536')
  await tid('machine-parameter-cancel').click()

  await tid('machine-from').selectOption('West.Tx[-1]')
  await tid('machine-from-index').fill('65536')
  await tid('machine-to').selectOption('East.Rx[-1]')
  const to = tid('machine-to-index')
  for (const invalid of ['-2', '65536']) {
    await to.fill(invalid)
    assert.equal(await tid('machine-connect').isDisabled(), true)
  }
  await to.fill('-1')
  await tid('machine-connect').click()
  await dialog.getByText('West.Tx[65536] → East.Rx[-1]', { exact: true }).waitFor()
  await tid('machine-port-add').click()
  await tid('machine-port-name').fill('Out')
  await tid('machine-port-physical').uncheck()
  await tid('machine-port-logical').check()
  await tid('machine-port-signal').fill('Data')
  await tid('machine-port-variable').selectOption('Tx[-1]')
  await tid('machine-port-variable-index').fill('65536')
  await tid('machine-port-save').click()
  await ready('machine-join-open')
  await ready('machine-from')
  assert.match(await dialog.locator('.machine-port-signals').innerText(), /Output DINT/)
  await tid('machine-join-open').click()
  assert.equal(await tid('machine-join-map').inputValue(), 'West.Tx[65536]')
  await tid('machine-join-apply').click()
  await ready('machine-join-open')
  await close()
  await field('Offset').fill('33')
  await apply('Offset', 33)
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => {
    const w = window.__oip.controller.plcWatch
    return w?.['West.Result'] === 33 && w['East.Result'] === 40
  })
  assert.deepEqual(await page.evaluate(() => {
    const { controller, store } = window.__oip
    const w = controller.plcWatch
    return {
      links: store.getState().controller.links.map(({ from, to }) => [from, to]),
      values: ['West.Tx[65536]', 'East.Rx[-1]', 'East.Rx[65535]', 'East.Rx[65536]'].map(tag => w[tag]),
    }
  }), {
    links: [['West.Tx[65536]', 'East.Rx[-1]'], ['West.Tx[65536]', 'East.Rx[65535]']],
    values: [33, 33, 33, 7],
  })
  await page.evaluate(() => window.__oip.controller.stop())
  assert.deepEqual(errors, [])
  console.log('PASS  Configured Rx[65536], rejected invalid and occupied cells and ran a signed array link between PLCs')
} finally {
  await browser?.close()
  vite.kill()
}
