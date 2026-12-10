// Install the Windows installer for all users, prove the installed copy boots, and uninstall it.
//
//   node scripts/desktop-allusers-check.mjs <Open-Industry-Project-Setup-x.y.z.exe> [--out <dir>] [--software-gl]
//
// `Setup.exe /S /allusers` is what a school's or a company's software management runs, as an administrator. The
// one-click installer has no such mode of its own: apps/desktop/installer.nsh sets it, from variables
// electron-builder's templates read. This is the check that a new electron-builder still reads them. It needs an
// administrator (a CI runner is one) and a machine with no copy installed for all users, which it would replace
// and then remove. So it is a step of the Desktop workflow, not something to run on your own computer.
//
// What it holds the install to:
//   1. the app is under Program Files, with the file that tells the app it is an all-users copy (updater.cjs);
//   2. the uninstall entry and the openindustry:// link are the machine's (HKLM), with none written for the user;
//   3. the installed app boots (scripts/desktop-smoke.mjs);
//   4. the entry's own silent uninstall command removes the folder and both keys.
// Exit 0 = all held; 1 = not.
/* global process, console, setTimeout */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const installer = args.find((a) => a.toLowerCase().endsWith('.exe'))
if (process.platform !== 'win32' || !installer) {
  console.error('usage (Windows, as an administrator): node scripts/desktop-allusers-check.mjs <Setup.exe> [--out <dir>] [--software-gl]')
  process.exit(2)
}
const outAt = args.indexOf('--out')
const smokeArgs = [...(outAt >= 0 ? ['--out', args[outAt + 1]] : []), ...(args.includes('--software-gl') ? ['--software-gl'] : [])]

const NAME = 'Open Industry Project'
const UNINSTALL = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
const LINK = 'SOFTWARE\\Classes\\openindustry'
const root = resolve(fileURLToPath(new URL('..', import.meta.url)))

let failures = 0
const expect = (cond, msg) => {
  if (cond) console.log('  ok:', msg)
  else {
    failures++
    console.error('  FAIL:', msg)
  }
}
const reg = (...a) => spawnSync('reg', a, { encoding: 'utf8' })
const hasKey = (key) => reg('query', key).status === 0
/** The app's uninstall entry under `hive`: its silent uninstall command, or null when there is no entry. */
function uninstallEntry(hive) {
  const found = reg('query', `${hive}\\${UNINSTALL}`, '/s', '/f', NAME, '/d')
  const key = found.stdout?.split(/\r?\n/).find((l) => l.startsWith('HKEY_'))
  if (found.status !== 0 || !key) return null
  const quiet = reg('query', key.trim(), '/v', 'QuietUninstallString').stdout?.match(/REG_SZ\s+(.+)/)?.[1]?.trim()
  return { key: key.trim(), quiet: quiet ?? '' }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (uninstallEntry('HKLM')) {
  console.error('desktop all-users check: REFUSED - a copy is already installed for all users here, and this would replace and remove it')
  process.exit(1)
}
const userBefore = uninstallEntry('HKCU')

console.log('--- 1. install for all users ---')
const run = spawnSync(resolve(installer), ['/S', '/allusers'], { stdio: 'inherit' })
expect(run.status === 0, `the installer exits 0 (it gave ${run.status})`)
const entry = uninstallEntry('HKLM')
expect(!!entry, 'the uninstall entry is in HKLM')
if (!entry) process.exit(1)
// "C:\Program Files\open-industry-project\Uninstall Open Industry Project.exe" /allusers /S
const uninstaller = entry.quiet.match(/^"([^"]+)"/)?.[1] ?? ''
const dir = dirname(uninstaller)
const exe = join(dir, `${NAME}.exe`)
console.log(`  installed to ${dir}`)
expect(dir.toLowerCase().startsWith(String(process.env.ProgramFiles).toLowerCase() + '\\'), 'it is under Program Files')
expect(/\s\/allusers\s/.test(entry.quiet + ' '), 'its uninstall command says /allusers')
expect(existsSync(exe), 'the app is there')
expect(existsSync(join(dir, 'all-users.txt')), 'all-users.txt marks it, so the app does not update itself')

console.log('--- 2. the keys are the machine\'s ---')
expect(hasKey(`HKLM\\${LINK}`), 'the openindustry:// link is in HKLM')
expect(JSON.stringify(uninstallEntry('HKCU')) === JSON.stringify(userBefore), 'nothing was written to the user\'s uninstall entries')

console.log('--- 3. the installed app boots ---')
try {
  execFileSync(process.execPath, [join(root, 'scripts', 'desktop-smoke.mjs'), exe, ...smokeArgs], { stdio: 'inherit' })
  expect(true, 'it boots')
} catch {
  expect(false, 'it boots')
}

console.log('--- 4. uninstall ---')
// the uninstaller copies itself to the temp folder and returns at once, so the folder is watched instead
spawnSync(uninstaller, ['/allusers', '/S'], { stdio: 'inherit' })
for (let i = 0; i < 120 && (existsSync(exe) || uninstallEntry('HKLM')); i++) await sleep(500)
expect(!existsSync(exe), 'the app is gone')
expect(!uninstallEntry('HKLM'), 'the uninstall entry is gone')
expect(!hasKey(`HKLM\\${LINK}`), 'the openindustry:// link is gone')

console.log(failures ? `\ndesktop all-users check: ${failures} FAILED` : '\ndesktop all-users check: ok')
process.exit(failures ? 1 : 0)
