// updater.cjs: a copy installed for all users does not update itself. `node --test apps/desktop/updater.test.cjs`.
// The per-user path runs electron-updater's own timers and is driven by e2e/verify-desktop-update-electron.mjs.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { readFileSync } = require('node:fs')
const { setupUpdater, installedForAllUsers, ALL_USERS_FILE } = require('./updater.cjs')

/** An updater that records what it was asked, and a shell that records what it said. */
function shell(feed) {
  const calls = { checks: 0, downloads: 0, installs: 0 }
  const said = []
  const autoUpdater = {
    on: () => {},
    checkForUpdates: async () => {
      calls.checks++
      if (feed instanceof Error) throw feed
      return feed
    },
    downloadUpdate: async () => void calls.downloads++,
    quitAndInstall: () => void calls.installs++,
  }
  const updater = setupUpdater({
    app: { isPackaged: true, getVersion: () => '2026.12.1' },
    dialog: { showMessageBox: async (...args) => (said.push(args.at(-1)), { response: 0 }) },
    getWindow: () => null,
    notifyReady: () => assert.fail('an all-users copy never has an update ready'),
    autoUpdater,
    allUsers: true,
  })
  return { updater, autoUpdater, calls, said }
}

test('the installer and the app agree on the file that marks an all-users copy', () => {
  const nsh = readFileSync(join(__dirname, 'installer.nsh'), 'utf8')
  assert.match(nsh, new RegExp(`!define OIP_ALL_USERS_FILE "${ALL_USERS_FILE.replace('.', '\\.')}"`))
  const exe = join('C:', 'Program Files', 'open-industry-project', 'Open Industry Project.exe')
  assert.equal(installedForAllUsers(exe, (p) => p === join('C:', 'Program Files', 'open-industry-project', ALL_USERS_FILE)), true)
  assert.equal(installedForAllUsers(exe, () => false), false)
})

test('an all-users copy neither checks on its own nor downloads nor installs', async () => {
  const { updater, autoUpdater, calls } = shell({ isUpdateAvailable: true, updateInfo: { version: '2026.12.2' } })
  assert.equal(autoUpdater.autoDownload, false)
  assert.equal(autoUpdater.autoInstallOnAppQuit, false)
  assert.equal(calls.checks, 0)
  updater.install()
  assert.equal(updater.readyVersion(), null)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(calls, { checks: 0, downloads: 0, installs: 0 })
})

test('asked, it names the new version and who installs it', async () => {
  const { updater, calls, said } = shell({ isUpdateAvailable: true, updateInfo: { version: '2026.12.2' } })
  await updater.checkInteractive(null)
  assert.equal(calls.checks, 1)
  assert.equal(calls.downloads, 0)
  assert.equal(said.length, 1)
  assert.equal(said[0].message, 'Version 2026.12.2 is available.')
  assert.match(said[0].detail, /installed for all users/)
  assert.match(said[0].detail, /2026\.12\.1/)
})

test('asked with nothing newer, or with no feed, it says so', async () => {
  const current = shell({ isUpdateAvailable: false, updateInfo: { version: '2026.12.1' } })
  await current.updater.checkInteractive(null)
  assert.equal(current.said[0].message, "You're up to date.")
  const offline = shell(new Error('net::ERR_INTERNET_DISCONNECTED'))
  await offline.updater.checkInteractive(null)
  assert.equal(offline.said[0].message, 'Could not check for updates.')
})
