// The update of an installed desktop app, against a feed on this machine: found, downloaded, checked and handed to
// the installer when the app closes. The installer itself never runs here (scripts/native-install-check.mjs).
/* global Buffer, window */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { openNative } from './_native-window.mjs'
import { spawnedPids } from './_procs.mjs'

if (process.platform !== 'win32') {
  console.log('SKIP: the app replaces itself only on Windows')
  process.exit(0)
}
const setup = Buffer.alloc(3_000_000, 'setup')
const hash = createHash('sha512').update(setup).digest('base64')
let served = { version: '2026.12.11', sha512: hash }
const asked = []
const server = createServer((req, res) => {
  asked.push(req.url)
  if (req.url === '/latest.yml') return res.end(`version: ${served.version}\npath: Setup-${served.version}.exe\nsha512: ${served.sha512}\n`)
  if (req.url === `/Setup-${served.version}.exe`) return res.end(setup)
  res.writeHead(404).end()
}).listen(0, '127.0.0.1')
await once(server, 'listening')

const root = resolve('e2e/out/native-update')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
process.env.OIP_BENCH_RELEASE = join(root, 'release.json')
writeFileSync(process.env.OIP_BENCH_RELEASE, JSON.stringify({ version: '2026.12.10', feed: `http://127.0.0.1:${server.address().port}/` }))
const says = (page, text) => page.getByTestId('desktop-update').filter({ hasText: text }).waitFor({ timeout: 30000 })
let app
async function open(name) {
  const dir = join(root, name)
  mkdirSync(dir)
  app = await openNative({ dir, exe, size: { width: 1200, height: 800 }, updated: true })
  return { dir, page: app.page }
}

try {
  {
    const { dir, page } = await open('restart')
    await says(page, 'Version 2026.12.11 is ready')
    assert.deepEqual(asked, ['/latest.yml', '/Setup-2026.12.11.exe'])
    const ended = once(app.child, 'exit')
    await page.getByRole('button', { name: 'Restart Now' }).click()
    assert.equal((await ended)[0], 0)
    const { path, args } = JSON.parse(readFileSync(join(dir, 'installed.json'), 'utf8'))
    assert.equal(basename(path), 'Setup-2026.12.11.exe')
    assert.deepEqual(readFileSync(path), setup)
    assert.deepEqual(args, ['/S', '--updated', '--force-run'])
  }
  {
    // A file that is not the one the feed describes. Closing the app then installs nothing.
    served = { version: '2026.12.12', sha512: createHash('sha512').update('other').digest('base64') }
    const { dir, page } = await open('damaged')
    await page.waitForFunction(() => window.__oip?.store?.getState().projectName, null, { timeout: 40000 })
    await page.locator('.help-button').click()
    await page.getByTestId('help-check-updates').click()
    await says(page, 'The downloaded update is damaged')
    served = { version: '2026.12.10', sha512: hash }
    await page.locator('.help-button').click()
    await page.getByTestId('help-check-updates').click()
    await says(page, 'Version 2026.12.10 is the latest')
    const ended = once(app.child, 'exit')
    await page.evaluate(() => window.__oipNative.window.close(''))
    await ended
    assert.ok(!existsSync(join(dir, 'installed.json')))
    assert.ok(!existsSync(join(dir, 'updates')))
  }
  {
    // Automatic updates turned off while one waits: it no longer installs on close, and Update brings it back.
    served = { version: '2026.12.11', sha512: hash }
    const { dir, page } = await open('manual')
    await says(page, 'Version 2026.12.11 is ready')
    await page.waitForFunction(() => window.__oip?.store?.getState().projectName, null, { timeout: 40000 })
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const auto = page.getByTestId('setting-automatic-updates')
    assert.ok(await auto.isChecked())
    await auto.locator('xpath=..').click()
    await says(page, 'Version 2026.12.11 is available')
    assert.ok(!(await auto.isChecked()))
    await page.screenshot({ path: join(root, 'manual.png') })
    let ended = once(app.child, 'exit')
    await page.evaluate(() => window.__oipNative.window.close(''))
    await ended
    assert.ok(!existsSync(join(dir, 'installed.json')))

    // The next start keeps the choice and downloads nothing by itself.
    asked.length = 0
    app = await openNative({ dir, exe, size: { width: 1200, height: 800 }, updated: true })
    await says(app.page, 'Version 2026.12.11 is available')
    assert.deepEqual(asked, ['/latest.yml'])
    await app.page.getByTestId('desktop-update').getByRole('button', { name: 'Update', exact: true }).click()
    await says(app.page, 'Version 2026.12.11 is ready')
    ended = once(app.child, 'exit')
    await app.page.getByRole('button', { name: 'Restart Now' }).click()
    await ended
    assert.ok(existsSync(join(dir, 'installed.json')))
  }
  console.log('PASS: native update')
} finally {
  if (app && spawnedPids.has(app.child.pid)) app.child.kill()
  server.close()
}
process.exit(0)
