// Exercises the native folder port and a real window close. Only
// the process started here and its disposable bench directory are touched.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { openNative } from './_native-window.mjs'
import { startServer } from './_server.mjs'
import { spawnedPids } from './_procs.mjs'

const dir = resolve('e2e/out/native-folders')
mkdirSync(dir, { recursive: true })
const project = resolve('examples/projects/jam-detect')
const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
try {
  const { browser, child, page } = await openNative({ dir, project, size: { width: 1440, height: 960 }, exe })
  page.on('pageerror', e => console.error(e))
  try {
    const ready = () => page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 90000 })
    await ready()
    // A command-line snapshot does not give the editor a grant to its source folder.
    assert.match(await page.evaluate(async root => (await window.oipProject.readAt(root)).error, project), /not been granted/)
    await page.keyboard.press('Control+s')
    await page.waitForFunction(() => {
      const state = window.__oip.store.getState()
      if (state.folderError) throw Error(state.folderError)
      return state.folderPath
    })
    const root = await page.evaluate(async () => {
      await window.__oipNative.flushProject()
      return window.__oip.store.getState().folderPath
    })
    assert.equal(dirname(root).toLowerCase(), join(dir, 'projects').toLowerCase())
    const program = join(root, 'plc', 'program.st')
    const saved = readFileSync(program, 'utf8')
    assert.match(saved, /JamAlarm/)
    const conflict = await page.evaluate(root => window.oipProject.write(root, [
      { path: 'plc/program.st', expect: null, contents: 'stale' },
      { path: '../program.st', expect: null, contents: 'outside' },
    ]), root)
    assert.deepEqual(conflict.moved, ['plc/program.st'])
    assert.deepEqual(conflict.failed, ['../program.st'])
    assert.equal(readFileSync(program, 'utf8'), saved)
    appendFileSync(program, '\n(* external edit *)\n')
    await page.waitForFunction(() => window.__oip.store.getState().stProgram.includes('external edit'))
    await page.reload()
    await ready()
    await page.waitForFunction(root => window.__oip.store.getState().folderPath === root, root)
    await page.evaluate(async () => {
      await window.__oipNative.flushProject()
      const { store } = window.__oip
      store.commitProgram('Edit', { source: store.getState().stProgram + '\n(* before close *)\n' })
    })
    assert.ok(spawnedPids.has(child.pid))
    // Windows takes the program's event window for the main one while the editor is minimized.
    const closed = once(child, 'exit', { signal: AbortSignal.timeout(30000) })
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `$p = Get-Process -Id $env:OIP_GATE_PID
Add-Type -Name User -Namespace Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int n);'
[void][Win.User]::ShowWindow($p.MainWindowHandle, 6); Start-Sleep 1; $p.Refresh()
if (!$p.CloseMainWindow()) { throw "No window to close" }`],
    { windowsHide: true, env: { ...process.env, OIP_GATE_PID: String(child.pid) } })
    const [code] = await closed
    assert.equal(code, 0)
    const final = readFileSync(program, 'utf8')
    assert.match(final, /external edit/)
    assert.match(final, /before close/)
    console.log('PASS native save, grants, write guards, external edit, reload and close')
  } finally {
    await browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
} finally {
  await vite.kill()
}
