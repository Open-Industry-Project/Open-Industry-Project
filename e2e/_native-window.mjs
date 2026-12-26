import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { freePort } from './_port.mjs'
import { ownSpawn, spawnedPids } from './_procs.mjs'

/** Drop what earlier runs left in `dir`: a Chromium profile each, and the files named after their process. */
function clean(dir) {
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!/^(profile|present|paints|error)-\d+/.test(name)) continue
    try { rmSync(join(dir, name), { recursive: true, force: true }) } catch { /* that run has not ended */ }
  }
}

/** `launcher`: `exe` starts the program as a process of its own, as an AppImage does.
 *  `updated`: start it as the Windows installer does after an update. */
export async function openNative({ dir, size, exe, scale = 1, project, link, launcher = false, updated = false }) {
  clean(dir)
  const port = await freePort()
  const endpoint = 'http://127.0.0.1:' + port
  const args = ['--bench', dir, '--width', String(size.width), '--height', String(size.height)]
  if (project) args.push('--project', project)
  if (link) args.push(link)
  if (updated) args.push('--updated')
  const child = ownSpawn(exe, args, { stdio: 'inherit', windowsHide: true, env: { ...process.env,
    OIP_CEF_DEBUG_PORT: String(port), OIP_CEF_SCALE: String(scale) } })
  child.on('exit', () => spawnedPids.delete(child.pid))
  try {
    const presented = () => {
      const name = launcher ? readdirSync(dir).find(file => file.startsWith('present-')) : 'present-' + child.pid
      return name && existsSync(join(dir, name)) ? join(dir, name) : undefined
    }
    const deadline = performance.now() + 90000
    while (performance.now() < deadline) {
      if (child.exitCode !== null || child.signalCode) throw Error('Native host exited with ' + (child.signalCode ?? child.exitCode))
      // CDP can attach to a provisional browser target before the
      // cross-origin isolated editor commits. Wait for its actual swapchain.
      const marker = presented()
      if (marker) {
        unlinkSync(marker)
        const browser = await chromium.connectOverCDP(endpoint)
        const page = browser.contexts()[0].pages().find(p => p.url().includes('/app/'))
        if (!page) throw Error('Native editor page not found')
        return { browser, page, child, endpoint }
      }
      await delay(50)
    }
    throw Error('Native host did not open the editor')
  } catch (error) {
    if (spawnedPids.has(child.pid)) child.kill()
    throw error
  }
}

/** The editor page without Playwright, which keeps a page focused and visible and takes its downloads while connected. */
export async function barePage(endpoint) {
  const targets = await fetch(endpoint + '/json/list').then(r => r.json())
  const socket = new WebSocket(targets.find(t => t.type === 'page' && t.url.includes('/app/')).webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(Error('No connection to the page')) })
  const waiting = new Map()
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    waiting.get(id)?.(error ?? result)
    waiting.delete(id)
  }
  const send = (method, params) => new Promise(resolve => {
    const id = Math.random() * 2 ** 31 | 0
    waiting.set(id, resolve)
    socket.send(JSON.stringify({ id, method, params }))
  })
  const page = {
    send,
    async evaluate(expression) {
      const { result, exceptionDetails, message } = await send('Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, userGesture: true })
      if (message || exceptionDetails) throw Error(message ?? exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    },
    async until(expression, timeout = 5000) {
      const end = performance.now() + timeout
      for (;;) {
        const value = await page.evaluate(expression)
        if (value) return value
        if (performance.now() > end) throw Error('Never true: ' + expression)
        await delay(25)
      }
    },
    close: () => socket.close(),
  }
  return page
}

// Print the client of the one native process we launched, even when the gate is
// offscreen. CDP can only see the UI layer, so it cannot test composition.
// `panel` takes the window of a panel. A width and a height resize the window instead.
export function clientShot(child, output, { width, height, panel } = {}) {
  if (!child.pid || child.exitCode !== null) throw Error('The native editor exited')
  const source = `
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class EditorWindow {
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr mode);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    public struct Rect { public int left, top, width, height; }
    delegate bool Each(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hwnd, System.Text.StringBuilder text, int size);
    public static IntPtr Find(int pid, bool panel) {
        var found = IntPtr.Zero;
        EnumWindows((hwnd, _) => {
            int owner;
            GetWindowThreadProcessId(hwnd, out owner);
            var title = new System.Text.StringBuilder(200);
            GetWindowTextW(hwnd, title, 200);
            if (owner != pid || !IsWindowVisible(hwnd) || title.ToString().EndsWith("Native") == panel) return true;
            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }
}
'@
$ErrorActionPreference = 'Stop'
$null = [EditorWindow]::SetThreadDpiAwarenessContext([IntPtr](-4))
$window = [EditorWindow]::Find([int]$env:OIP_PRINT_PID, [bool]$env:OIP_PRINT_PANEL)
if (!$window.ToInt64()) { throw 'No editor window' }
if ($env:OIP_PRINT_WIDTH) {
  $null = [EditorWindow]::SetWindowPos($window, [IntPtr]::Zero, 0, 0, $env:OIP_PRINT_WIDTH, $env:OIP_PRINT_HEIGHT, 22)
} else {
  $r = New-Object EditorWindow+Rect
  if (![EditorWindow]::GetClientRect($window, [ref]$r)) { throw 'Cannot read client rectangle' }
  $image = New-Object System.Drawing.Bitmap($r.width, $r.height)
  $graphics = [System.Drawing.Graphics]::FromImage($image)
  $dc = $graphics.GetHdc()
  try {
    if (![EditorWindow]::PrintWindow($window, $dc, 3)) { throw 'Cannot print editor' }
  } finally {
    $graphics.ReleaseHdc($dc)
    $graphics.Dispose()
  }
  $image.Save($env:OIP_PRINT_OUTPUT, [System.Drawing.Imaging.ImageFormat]::Png)
  $image.Dispose()
}
`
  execFileSync('powershell.exe', ['-NoProfile', '-Command', source], { windowsHide: true, env: {
    ...process.env, OIP_PRINT_PID: String(child.pid), OIP_PRINT_OUTPUT: output,
    OIP_PRINT_WIDTH: width, OIP_PRINT_HEIGHT: height, OIP_PRINT_PANEL: panel ? '1' : undefined,
  } })
}
