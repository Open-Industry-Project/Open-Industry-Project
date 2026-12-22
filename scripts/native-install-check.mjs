// Installs the desktop app from its real packages, starts it, and removes it again. For a CI machine: it refuses to
// run elsewhere, because it would replace and then remove the copy of whoever uses the computer.
//
//   node scripts/native-install-check.mjs <Setup.exe>             over the released app, as its updater does
//   node scripts/native-install-check.mjs <Setup.exe> --all-users under Program Files, as software management does
//   node scripts/native-install-check.mjs --start <program>       only start an installed program (Linux)
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openNative } from '../e2e/_native-window.mjs'
import { FEED } from './native-installer.mjs'

if (!process.env.CI) throw Error('This installs and removes the desktop app. It runs only in CI.')
const allUsers = process.argv.includes('--all-users')
const starts = process.argv.includes('--start')
const target = process.argv.slice(2).find(a => !a.startsWith('--'))
const UNINSTALL = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'

async function until(what, check) {
  for (let i = 0; i < 240; i++) {
    if (check()) return
    await delay(500)
  }
  throw Error('Timed out: ' + what)
}

/** The program shows the editor and finds the native parts beside it. */
async function start(exe) {
  const { page, child } = await openNative({ dir: mkdtempSync(join(tmpdir(), 'oip-start-')), exe,
    size: { width: 1200, height: 800 }, launcher: exe.endsWith('.AppImage') })
  await page.waitForFunction(() => window.__oip?.store?.getState().projectName, null, { timeout: 60000 })
  assert.ok(await page.evaluate(() => window.crossOriginIsolated))
  const ended = once(child, 'exit')
  // The page has window buttons only on Windows. Elsewhere Chromium closes the page, and the program ends with it.
  if (process.platform === 'win32') await page.evaluate(() => window.__oipNative.window.close(''))
  else await page.close()
  const [code] = await Promise.race([ended, delay(30000, ['still running'], { ref: false })])
  assert.equal(code, 0, 'The program did not end cleanly')
  console.log('Started', exe)
}

function entry(hive) {
  const found = spawnSync('reg', ['query', `${hive}\\${UNINSTALL}`, '/s', '/f', 'Open Industry Project', '/d'], { encoding: 'utf8' })
  const key = found.stdout.split(/\r?\n/).find(line => line.startsWith('HKEY_'))?.trim()
  if (!key) return
  const value = name => new RegExp(`${name}\\s+REG_SZ\\s+(.+)`).exec(execFileSync('reg', ['query', key, '/v', name], { encoding: 'utf8' }))?.[1].trim()
  return { version: value('DisplayVersion'), remove: /^"([^"]+)"/.exec(value('QuietUninstallString'))[1] }
}

/** The installer that people have, from the public feed. */
async function released() {
  const feed = await (await fetch(FEED + 'latest.yml')).text()
  const [, name] = /^path:\s*([\w.-]+)\s*$/m.exec(feed)
  const [, sha512] = /^sha512:\s*(\S+)\s*$/m.exec(feed)
  const bytes = Buffer.from(await (await fetch(FEED + name)).arrayBuffer())
  assert.equal(createHash('sha512').update(bytes).digest('base64'), sha512)
  const path = join(mkdtempSync(join(tmpdir(), 'oip-released-')), name)
  writeFileSync(path, bytes)
  return path
}

if (starts) {
  await start(resolve(target))
  process.exit(0)
}
const hive = allUsers ? 'HKLM' : 'HKCU'
assert.ok(!entry('HKLM') && !entry('HKCU'), 'The app is installed here already')
const setup = resolve(target)
let before
if (!allUsers) {
  execFileSync(await released(), ['/S'], { stdio: 'inherit' })
  before = entry(hive)
  assert.ok(before, 'The released app did not install')
  console.log('Released version', before.version)
}
execFileSync(setup, allUsers ? ['/S', '/allusers'] : ['/S', '--updated'], { stdio: 'inherit' })
const now = entry(hive)
assert.ok(now, 'The app did not install')
const folder = dirname(now.remove)
const exe = join(folder, 'Open Industry Project.exe')
if (before) {
  assert.equal(folder, dirname(before.remove), 'The update went to another folder')
  assert.notEqual(now.version, before.version)
  assert.ok(!existsSync(join(folder, 'resources/app.asar')), 'Files of the released app are left')
} else {
  assert.ok(folder.toLowerCase().startsWith(process.env.ProgramFiles.toLowerCase()), folder)
  assert.ok(!entry('HKCU'))
}
assert.equal(existsSync(join(folder, 'all-users.txt')), allUsers)
assert.equal(JSON.parse(readFileSync(join(folder, 'release.json'), 'utf8')).version, now.version)
const link = `${hive}\\Software\\Classes\\openindustry\\shell\\open\\command`
assert.ok(execFileSync('reg', ['query', link, '/ve'], { encoding: 'utf8' }).includes(`"${exe}" "%1"`))
await start(exe)
// The uninstaller goes on from a copy of itself after this returns.
execFileSync(now.remove, [allUsers ? '/allusers' : '/currentuser', '/S'], { stdio: 'inherit' })
await until('the app is removed', () => !existsSync(exe) && !entry(hive))
assert.notEqual(spawnSync('reg', ['query', link]).status, 0, 'The link is left')
console.log('PASS: install', allUsers ? 'for all users' : 'over the released app')
process.exit(0)
