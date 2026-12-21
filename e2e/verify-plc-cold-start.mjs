// Open the editor before any project PLC can warm the page's lexer.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { showPlcEditor } from './_plc.mjs'
import { startServer } from './_server.mjs'

const { url, vite } = await startServer({ appPath: '/app/?hook' })
let browser
try {
  browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(url, { timeout: 120000 })
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 90000 })
  const ready = () => page.evaluate(async () => (await import('/src/plc/controllerCompiler.ts')).programCompilerReady())
  assert.equal(await ready(), false, 'An empty project should leave the page compiler unloaded')
  await showPlcEditor(page, { timeout: 90000 })
  assert.equal(await ready(), true, 'The editor needs the lexer before the first edit')
  const source = 'PROGRAM Station\nVAR_INPUT Bank : ARRAY[-1..65536] OF DINT; END_VAR\nEND_PROGRAM'
  await page.locator('.cm-content').first().focus()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(source)
  await page.getByTestId('org-pou').filter({ hasText: 'Station' }).waitFor()
  assert.equal(await page.evaluate(async () => {
    const { parseStructure } = await import('/src/plc/structure.ts')
    return parseStructure(window.__oip.store.getState().stProgram).ast?.programDefs[0]?.decls[0]?.name
  }), 'Bank')
  assert.deepEqual(errors, [])
  console.log('PASS  The first PLC edit in a blank project has a ready lexer and readable array declarations')
} finally {
  await browser?.close()
  vite.kill()
}
