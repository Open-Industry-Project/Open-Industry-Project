// The desktop editor is a local program: left alone, it talks to nothing but its own host on this computer, and
// Chromium starts none of its own services. Some of those begin minutes after the start, so this idles past three.
// `node e2e/verify-native-quiet.mjs [seconds]`
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { openNative } from './_native-window.mjs'
import { spawnedPids } from './_procs.mjs'
import { startServer } from './_server.mjs'

const seconds = Number(process.argv[2] ?? 200)
const dir = resolve(process.env.OIP_NATIVE_RESULTS ?? 'e2e/out/native-quiet')
const log = join(dir, 'net.json')
mkdirSync(dir, { recursive: true })
rmSync(log, { force: true })
process.env.OIP_CEF_NETLOG = log

/** What each process under `root` is: the host, a kind of Chromium child or another program. */
function kinds(root) {
  const rows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'],
  { windowsHide: true, maxBuffer: 64 << 20 }))
  const tree = new Map([[root, 'host']])
  for (let grew = true; grew;) {
    grew = false
    for (const { ProcessId: id, ParentProcessId: parent, Name, CommandLine } of rows) {
      if (tree.has(id) || !tree.has(parent)) continue
      const of = name => new RegExp(`--${name}=([\\w.-]+)`).exec(CommandLine ?? '')?.[1]
      tree.set(id, of('utility-sub-type') ?? of('type') ?? Name)
      grew = true
    }
  }
  return new Set(tree.values())
}

const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
let origin, errors
const processes = new Set()
try {
  const { browser, page, child } = await openNative({ dir, size: { width: 1440, height: 900 }, exe })
  try {
    await page.waitForFunction(() => window.__oip?.view && !window.__oip.assetsBusy(), null, { timeout: 120000 })
    origin = new URL(page.url()).host
    const end = performance.now() + seconds * 1000
    while (performance.now() < end) {
      for (const kind of kinds(child.pid)) processes.add(kind)
      await delay(2000)
    }
    errors = readFileSync(join(dir, 'profile-' + child.pid, 'cef.log'), 'utf8').split('\n').filter(line => line.includes(':ERROR:'))
  } finally {
    await browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
} finally {
  await vite.kill()
}

// One event stands on each line. The last may be cut off, since the editor was stopped.
const [head, , ...lines] = readFileSync(log, 'utf8').split('\n')
const names = Object.fromEntries(Object.entries(JSON.parse(head.replace(/,$/, '') + '}').constants.logEventTypes).map(([k, v]) => [v, k]))
const outside = new Map()
let requests = 0
for (const line of lines) {
  let event
  try { event = JSON.parse(line.replace(/,$/, '')) } catch { continue }
  const { params = {} } = event, name = names[event.type]
  const note = (what, where) => outside.set(what + ' ' + where, (outside.get(what + ' ' + where) ?? 0) + 1)
  if (name === 'URL_REQUEST_START_JOB' && params.url) {
    requests++
    const url = new URL(params.url)
    if (/^(http|ws)s?:$/.test(url.protocol) && url.host !== origin) note('request', url.origin)
  }
  if (name === 'TCP_CONNECT_ATTEMPT' && params.address && !/^(127\.0\.0\.1|\[::1\]):/.test(params.address)) note('connection', params.address)
  // Chromium opens a datagram socket to see whether the computer has a route for IPv6. It sends nothing.
  if (name === 'UDP_BYTES_SENT') note('datagram', params.address)
  // Windows is set to look for a proxy on the local network by this name.
  if (name === 'HOST_RESOLVER_MANAGER_JOB' && params.host && params.host !== 'wpad:80') note('lookup', params.host)
}
console.log(requests, 'requests in', seconds, 's. Processes:', [...processes].join(', '))
assert.ok(requests > 20, 'The log does not hold the requests of the editor itself')
assert.deepEqual(Object.fromEntries(outside), {}, 'The editor reached for something outside this computer')
const expected = new Set(['host', 'crashpad-handler', 'gpu-process', 'renderer', 'network.mojom.NetworkService', 'storage.mojom.StorageService',
  'oip-headless.exe', 'conhost.exe'])
assert.deepEqual([...processes].filter(kind => !expected.has(kind)), [], 'Chromium started a service the editor has no use for')
assert.deepEqual(errors, [], 'Chromium logged errors')
console.log('PASS native quiet')
