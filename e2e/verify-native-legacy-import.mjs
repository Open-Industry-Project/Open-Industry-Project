// The first start of the desktop app takes over the Electron app's projects. Chromium has to decode a profile whose
// origin is oip://app, so this has the app's own hidden page write one, then imports that profile from disk.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import console from 'node:console'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { freePort } from './_port.mjs'
import { ownSpawn, spawnedPids } from './_procs.mjs'

const out = resolve('e2e/out/native-legacy')
rmSync(out, { recursive: true, force: true })
const PROJECT = name => ({ version: 9, name, scene: { version: 1, parts: [] } })

/** Runs in the hidden page before its own script: fills the database that script is about to read. */
const seed = `(() => {
  const list = indexedDB.databases.bind(indexedDB)
  let filled
  const fill = async () => {
    const open = (name, stores, key) => new Promise((ok, no) => {
      const r = indexedDB.open(name, 1)
      r.onupgradeneeded = () => stores.forEach(s => r.result.createObjectStore(s, { keyPath: key }))
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error)
    })
    const put = (db, store, rows) => new Promise((ok, no) => {
      const tx = db.transaction(store, 'readwrite', { durability: 'strict' })
      rows.forEach(r => tx.objectStore(store).put(r)); tx.oncomplete = ok; tx.onabort = () => no(tx.error)
    })
    const bytes = new Uint8Array(3e5).map((_, i) => i * 31)
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('')
    const project = ${PROJECT.toString().replace('name =>', '(name) =>')}
    const docs = await open('oip-web', ['docIndex', 'docPayload'], 'id')
    await put(docs, 'docIndex', ['a', 'b', 'c'].map((n, i) => ({ id: 'doc-' + n, name: 'Line ' + n, updatedAt: 1000 + i })))
    await put(docs, 'docPayload', [
      { id: 'doc-a', text: JSON.stringify(project('Line a')) },
      { id: 'doc-b', project: project('Line b') },
      { id: 'doc-c', text: JSON.stringify(project('Line c')) }])
    docs.close()
    const assets = await open('oip-web-assets', ['bytes', 'meta'], 'sha')
    await put(assets, 'bytes', [{ sha, bytes }, { sha: '0'.repeat(64), bytes: new Uint8Array(4) }])
    assets.close()
    localStorage.setItem('oip-web/document-id', 'doc-a')
    localStorage.setItem('oip-web/project-journal/doc-a', JSON.stringify(project('Line a, last edit')))
    localStorage.setItem('oip-web/colorrecents', '["#123456"]')
  }
  indexedDB.databases = async () => { await (filled ??= fill()); return list() }
})()`

/** Starts the app and drives it over CDP from before the hidden page exists. `reader`: 'seed', 'hold' or nothing. */
async function start(name, profile, reader) {
  const dir = join(out, name)
  mkdirSync(dir, { recursive: true })
  const port = await freePort()
  const child = ownSpawn(exe, ['--bench', dir, '--width', '1440', '--height', '960'], { stdio: 'inherit', windowsHide: true,
    env: { ...process.env, OIP_CEF_DEBUG_PORT: String(port), OIP_LEGACY_PROFILE: profile } })
  child.on('exit', () => spawnedPids.delete(child.pid))
  let socket
  for (let i = 0; !socket; i++) {
    try {
      const { webSocketDebuggerUrl } = await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json())
      socket = new WebSocket(webSocketDebuggerUrl)
    } catch (e) {
      if (i > 600 || child.exitCode !== null) throw e
      await delay(20)
    }
  }
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no })
  const waiting = new Map()
  let id = 0
  let editor = null
  let held = false
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    waiting.set(++id, { ok, no })
    socket.send(JSON.stringify({ id, method, params, sessionId }))
  })
  socket.onmessage = async ({ data }) => {
    const m = JSON.parse(data)
    if (m.id) {
      const w = waiting.get(m.id)
      waiting.delete(m.id)
      return m.error ? w.no(Error(m.error.message)) : w.ok(m.result)
    }
    if (m.method !== 'Target.attachedToTarget') return
    const { sessionId, targetInfo } = m.params
    try {
      // A page has no address yet when it attaches. The editor is always the first.
      if (targetInfo.type === 'page' && editor === null) editor = sessionId
      else if (targetInfo.type === 'page') {
        if (reader === 'hold') return void (held = true)
        if (reader === 'seed') {
          // A paused page answers only once it runs, so nothing here waits for it.
          send('Page.enable', {}, sessionId).catch(() => {})
          send('Page.addScriptToEvaluateOnNewDocument', { source: seed }, sessionId).catch(() => {})
        }
      }
      await send('Runtime.runIfWaitingForDebugger', {}, sessionId)
    } catch { /* that target has closed */ }
  }
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, editor)
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  const until = async (what, test, ms = 45000) => {
    for (const end = performance.now() + ms; ;) {
      const value = await Promise.resolve().then(test).catch(() => null)
      if (value) return value
      if (performance.now() > end) throw Error('Timed out: ' + what)
      await delay(50)
    }
  }
  return {
    dir, child, evaluate, until,
    held: () => until('the hidden page', () => held),
    ready: () => until('the editor', () => editor && evaluate('!!window.__oip?.controller')),
    notice: () => until('a notice', () => evaluate('window.__oip.store.getState().saveNotice')),
    async close() {
      const ended = once(child, 'exit', { signal: AbortSignal.timeout(30000) })
      void evaluate('void window.__oipNative.window.close()').catch(() => {})
      const [code] = await ended
      assert.equal(code, 0, name + ' ended with ' + code)
    },
  }
}
const marker = app => JSON.parse(readFileSync(join(app.dir, 'legacy-import.json'), 'utf8'))
const library = `(async () => {
  const ask = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
  const all = async (n, s) => { const d = await ask(indexedDB.open(n)); try { return await ask(d.transaction(s).objectStore(s).getAll()) } finally { d.close() } }
  return { rows: (await all('oip-web', 'docPayload')).map(r => [r.id, JSON.parse(r.text).name]),
    dates: (await all('oip-web', 'docIndex')).map(r => r.updatedAt),
    models: (await all('oip-web-assets', 'bytes')).map(r => r.bytes.length),
    colours: localStorage.getItem('oip-web/colorrecents'), folders: (await window.oipProject.folders()).map(f => f.docId) }
})()`

try {
  // An empty database folder is enough for the app to open its page, which then fills the copy.
  const blank = join(out, 'blank')
  mkdirSync(join(blank, 'IndexedDB/oip_app_0.indexeddb.leveldb'), { recursive: true })
  const writer = await start('writer', blank, 'seed')
  await writer.ready()
  assert.match((await writer.notice()).message, /3 projects/)
  const copy = join(writer.dir, readdirSync(writer.dir).find(n => n.startsWith('profile-')), 'LegacyImport')
  assert.ok(existsSync(join(copy, 'IndexedDB/oip_app_0.indexeddb.leveldb')))

  if (process.platform === 'win32') {
    const busy = await start('busy', copy)
    await busy.ready()
    assert.match((await busy.notice()).message, /still open/)
    assert.ok(!existsSync(join(busy.dir, 'legacy-import.json')), 'an open app must not use up an attempt')
    await busy.close()
  }
  await writer.close()

  const old = join(out, 'old')
  cpSync(copy, old, { recursive: true, filter: from => !/Cache|LOCK$/.test(from) })
  const root = join(out, 'folders', 'Line c')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(old, 'project-folders.json'), JSON.stringify({ version: 1, folders: [{ docId: 'doc-c', path: root, name: 'Line c' }] }))
  const before = JSON.stringify(readdirSync(old, { recursive: true }).sort())

  const reader = await start('reader', old)
  await reader.ready()
  const notice = await reader.notice()
  assert.match(notice.message, /3 projects.*1 item could not be read/)
  const got = await reader.evaluate(library)
  assert.deepEqual(got, { rows: [['doc-a', 'Line a, last edit'], ['doc-b', 'Line b'], ['doc-c', 'Line c']], dates: [1000, 1001, 1002],
    models: [3e5], colours: '["#123456"]', folders: ['doc-c'] })
  assert.deepEqual(marker(reader), { done: true })
  assert.equal(JSON.stringify(readdirSync(old, { recursive: true }).sort()), before, 'the old profile changed')
  // The project that was open there opens here, without the demo's address.
  await reader.evaluate(`void location.assign(location.pathname + '?webgpu&hook')`)
  await reader.until('the imported project', () => reader.evaluate(`window.__oip?.store.getState().projectName === 'Line a, last edit'`))
  assert.equal(await reader.evaluate('window.__oip.store.getState().saveNotice'), null, 'it imported twice')
  await reader.close()

  // A damaged database reads as an empty one. That is a failure, not an import of nothing.
  const db = join(old, 'IndexedDB/oip_app_0.indexeddb.leveldb')
  for (const name of readdirSync(db)) writeFileSync(join(db, name), 'damaged')
  const damaged = await start('damaged', old)
  await damaged.ready()
  assert.match((await damaged.notice()).message, /tries again/)
  assert.deepEqual(marker(damaged), { attempts: 1 })
  await damaged.close()

  // Closing the app while the hidden page is stuck must not hang or crash it.
  const stuck = await start('stuck', copy, 'hold')
  await stuck.held()
  await stuck.close()
  console.log('PASS earlier projects, models, settings and folders come over once, and failures are reported')
} finally {
  for (const pid of spawnedPids) try { process.kill(pid) } catch { /* ended */ }
}
