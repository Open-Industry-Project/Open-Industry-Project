// Exercise the staged editor and its independent native compiler.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { openNative } from './_native-window.mjs'
import { showPlcEditor } from './_plc.mjs'
import { startServer } from './_server.mjs'
import { spawnedPids } from './_procs.mjs'

const dir = resolve('e2e/out/native-program')
mkdirSync(dir, { recursive: true })
const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
try {
  const { browser, child, page } = await openNative({ dir, size: { width: 1440, height: 960 }, scale: 1, exe })
  try {
    await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 90000 })
    const head = 'VAR InputCount, Total : DINT; END_VAR'
    const source = head + '\nTotal := InputCount;\n' + 'Total := Total + 1;\n'.repeat(300)
    await page.evaluate(source => {
      const store = window.__oip.store
      store.loadScene({ version: store.getState().scene.version, parts: [] })
      store.loadStProgram(source)
    }, source)
    await showPlcEditor(page, { timeout: 90000 })
    const code = page.locator('.cm-content').first()
    await code.getByText(head, { exact: true }).first().waitFor()
    const issue = code.locator('.cm-lintRange-error').first()
    const checked = () => performance.getEntriesByName('oip:program')
      .some(({ detail: m }) => m.event === 'reply' && m.status === 'check' && !m.dropped)
    await page.waitForFunction(checked)
    const checks = []
    for (const bad of [true, false]) {
      await page.evaluate(() => performance.clearMarks('oip:program'))
      await code.focus()
      await page.keyboard.press('Control+Home')
      await page.keyboard.press('Shift+End')
      await page.keyboard.insertText(bad ? head.replace('InputCount', 'Different') : head)
      await issue.waitFor({ state: bad ? 'visible' : 'hidden', timeout: 30000 })
      if (bad) assert.equal(await issue.textContent(), 'InputCount')
      await page.waitForFunction(() => {
        const marks = performance.getEntriesByName('oip:program').map(m => m.detail)
        return marks.some(m => m.event === 'reply' && m.kind === 'check' && !m.dropped &&
          marks.some(s => s.event === 'send' && s.id === m.id))
      }, null, { timeout: 30000 })
      const marks = await page.evaluate(() => performance.getEntriesByName('oip:program').map(m => m.detail))
      const sends = marks.filter(m => m.event === 'send')
      const check = marks.find(m => m.event === 'reply' && m.kind === 'check' && !m.dropped && sends.some(s => s.id === m.id))
      assert.equal(check.status, 'check')
      assert.equal(check.backend, 'native')
      assert.ok(sends.some(m => m.id <= check.id && m.payload === 'edit' && m.sourceBytes < 64), JSON.stringify(marks))
      assert.ok(!sends.some(m => m.restart), 'An edit restarted the worker')
      assert.ok(!marks.some(m => m.event === 'failure' || m.status === 'failed' || m.status === 'resync'), JSON.stringify(marks))
      checks.push(check)
    }
    await page.waitForFunction(after => performance.getEntriesByName('oip:program').some(({ detail: m }) =>
      m.id > after && m.event === 'reply' && m.status === 'organizer' && m.backend === 'native' && !m.dropped),
    checks.at(-1).id, { timeout: 30000 })
    console.log('PASS native diagnostics, correction, organizer and worker session', checks)
  } finally {
    await browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
} finally {
  await vite.kill()
}
