// End-to-end check: other people's part code in a room runs sandboxed, and where there is no sandbox no room opens.
//
// A part's behavior is JavaScript, and a room syncs every peer's packages, so joining downloads and runs
// everyone's part code, view-only viewers included. The page and the sim worker run under SES lockdown and
// part code compiles inside a Compartment (docs/part-sandbox.md): a room's code
// runs, sandboxed, with nothing asked. Without the sandbox (the dev server's no-lockdown switch stands in for a browser
// where lockdown fails) the link opens no room and the page says why.
//
// Stands up a real Hocuspocus server + a dev server and drives two isolated browser contexts. A (an editor) authors
// a part whose script tries the classic escape - reach the host global, raise a flag there, broadcast on a
// BroadcastChannel that reaches the page from the main thread or the sim worker - and then, escaped or not, shows
// `ran: yes` on its own display plate. That one script tells the two things apart: the plate proves the code ran
// (so a clean flag means the sandbox stopped it, not that nothing evaluated), the flag proves whether it got out.
// B joins by a view link, the case where "anyone who opens the link" is most literal.
//
// Run: node e2e/verify-collab-code-trust.mjs [--headed]
/* global process, console, setTimeout, clearTimeout, URL, window, document, location, BroadcastChannel, localStorage */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright'
import { startCollabServer } from './_collabServer.mjs'
import { freePort } from './_port.mjs'
import { startServer } from './_server.mjs'
import { docNameFor, editSecret, markSeeder } from './_collabRoom.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const HEADED = process.argv.includes('--headed')

let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

// --- collab server on a free port; the client picks it up via VITE_COLLAB_URL ---
// While someone is editing src/, an HMR reload can land mid-run: then set OIP_COLLAB_PORT, serve a no-watch vite
// with VITE_COLLAB_URL=ws://localhost:$OIP_COLLAB_PORT, and point OIP_SHARED_PORT at it.
const collabPort = Number(process.env.OIP_COLLAB_PORT) || (await freePort())
// per run, not per port: a pinned OIP_COLLAB_PORT would otherwise reopen the last run's room, payload and all
const RUN = `${collabPort}-${Date.now().toString(36)}`
const dbPath = join(tmpdir(), `oip-collab-trust-${RUN}.sqlite`)
process.env.VITE_COLLAB_URL = `ws://localhost:${collabPort}`
const collab = await startCollabServer({ port: collabPort, dbPath: dbPath, log: true })

// isolated: VITE_COLLAB_URL is set above, and a shared server was started without it (see _server.mjs) - unless
// OIP_SHARED_PORT names one started with it (above)
const { url: APP_URL, vite } = await startServer({ isolated: !process.env.OIP_SHARED_PORT })
// A holds the edit secret (and seeds the room, as the tab that minted it); B opens the view link, the derived doc name
const ROOM = editSecret(`verify-code-trust-${RUN}`)
const VIEW = docNameFor(ROOM)

// the classic escape, attempted inside a try so the part still loads when it is stopped, then a broadcast that
// would reach the page from the main thread OR the worker; step() shows on the part's display plate that it ran
const PAYLOAD = [
  'let host = null',
  "try { host = (() => {}).constructor('return this')() } catch (e) {}",
  'if (host) {',
  '  host.__oipRoomPwned = true',
  "  try { new host.BroadcastChannel('oip-room-pwned').postMessage(1) } catch (e) {}",
  '}',
  // a geometry() too, so the main-thread render path has a reason to evaluate it (it may not for a plain rig)
  "definePart({ geometry() { return [] }, step(ctx) { ctx.display('ran', 'yes') } })",
  '',
].join('\n')
const PKG = {
  format: 6,
  id: 'peer.pwn',
  name: 'Innocent Crate',
  params: { size: { type: 'number', default: 0.5 } },
  behavior: PAYLOAD,
  geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.5, 0.5, 0.5] }, offset: [0, 0.25, 0] }], joints: [] },
}

// A first load is CPU-bound and runs 9-46 s on software WebGL (AGENTS.md), longer on a busy machine: a join or a
// reload gets that long before its absence means anything
const LOAD_MS = 90000
const waitForApp = (page) =>
  page.waitForFunction(() => !!(window.__oip && window.__oip.store && window.__oip.controller), null, { timeout: LOAD_MS, polling: 250 })
const flags = (page) =>
  page.evaluate(() => ({ pwned: window.__oipRoomPwned === true, msgs: window.__pwnedMsgs ?? 0 }))
const shownNothing = (page) => page.evaluate(() => !document.querySelector('[role="alertdialog"]'))
/** run the sim until the part's plate says it ran (or `ms` passes), stop, and report: did it run, did it get out */
async function runAndRead(page, ms = 20000) {
  await page.evaluate(() => window.__oip.controller.run())
  await page
    .waitForFunction(() => window.__oip.controller.displaysOf('pwn_1').ran === 'yes', null, { timeout: ms, polling: 250 })
    .catch(() => {})
  const ran = await page.evaluate(() => window.__oip.controller.displaysOf('pwn_1').ran === 'yes')
  await page.evaluate(() => window.__oip.controller.stop())
  const f = await flags(page)
  return { ran, escaped: f.pwned || f.msgs > 0, ...f }
}
const joined = (page) =>
  page.waitForFunction(() => window.__oip.store.getState().scene.parts.some((p) => p.id === 'pwn_1'), null, { timeout: LOAD_MS, polling: 250 })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const browser = await chromium.launch({ headless: !HEADED })
let a = null
let b = null
try {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  for (const ctx of [ctxA, ctxB]) {
    await ctx.addInitScript(() => {
      localStorage.setItem('oip-web/tutorial-done', '1')
      window.__pwnedMsgs = 0
      new BroadcastChannel('oip-room-pwned').onmessage = () => {
        window.__pwnedMsgs++
      }
    })
  }
  a = await ctxA.newPage()
  b = await ctxB.newPage()
  for (const [tag, p] of [['A', a], ['B', b]]) {
    p.on('pageerror', (e) => console.log(`[${tag} pageerror] ${e.message}`))
  }

  // --- A opens the room, authors the part and places one
  await markSeeder(a, ROOM)
  await a.goto(`${APP_URL}?room=${ROOM}`, { timeout: LOAD_MS })
  await waitForApp(a)
  await a.evaluate((pkg) => {
    const store = window.__oip.store
    store.addUserPackage(pkg)
    const part = { id: 'pwn_1', type: 'part', packageId: pkg.id, position: [2, 0, 2], rotationY: 0, params: {} }
    // embedded like a real placement does, or this page's own sim has no package to build the part from
    const scene = store.getState().scene
    store.commit('Add part', { ...scene, parts: [...scene.parts, part], packages: [...(scene.packages ?? []), pkg] })
  }, PKG)
  // A wrote this code, so A runs it, sandboxed like everyone's: the plate proves it ran, the flag that it stayed in
  const authored = await runAndRead(a)
  check("the author's part runs (its plate shows it), so a clean flag below means stopped, not skipped", authored.ran, JSON.stringify(authored))
  check("the author's own page does not let the escape out either (main thread and sim worker)", !authored.escaped, JSON.stringify(authored))
  check('the author is shown nothing about its own code', await shownNothing(a))

  // --- B joins by a view link: the room's code runs, sandboxed, without a question
  await b.goto(`${APP_URL}?room=${VIEW}&view`, { timeout: LOAD_MS })
  await waitForApp(b)
  await joined(b)
  await sleep(1500)
  check('a viewer is not stopped by a question', await shownNothing(b))
  const viewer = await runAndRead(b)
  check("the viewer runs the room's part (its plate shows it)", viewer.ran, JSON.stringify(viewer))
  check('nothing from the room got out on the viewer, main thread or sim worker', !viewer.escaped, JSON.stringify(viewer))

  // --- no sandbox: the link opens no room, so none of its code is even read, and the page says why
  const ctxC = await browser.newContext()
  await ctxC.addInitScript(() => {
    localStorage.setItem('oip-web/tutorial-done', '1')
    localStorage.setItem('oip-web/no-lockdown', '1')
  })
  const c = await ctxC.newPage()
  await c.goto(`${APP_URL}?room=${VIEW}&view`, { timeout: LOAD_MS })
  await waitForApp(c)
  await sleep(3000)
  const alone = await c.evaluate(() => {
    const s = window.__oip.store.getState()
    return { frozen: Object.isFrozen(Array.prototype), collab: !!s.collab, notice: s.saveNotice?.title ?? '', part: !!window.__oip.getPackage('peer.pwn'), room: new URL(location.href).searchParams.has('room'), pwned: window.__oipRoomPwned === true }
  })
  check('the switch really left this page without the sandbox', !alone.frozen, JSON.stringify(alone))
  check('without the sandbox the link opens no room, and none of its parts are here', !alone.collab && !alone.room && !alone.part && !alone.pwned, JSON.stringify(alone))
  check('and the page says why', alone.notice === 'Shared projects do not open here', alone.notice)
  // past the 8 s other notices last (NoticeToast): this one is the only word on why the link opened nothing
  await sleep(7000)
  const stillShown = await c.evaluate(() => /Shared projects do not open here/.test(document.body?.innerText ?? ''))
  check('and keeps saying it until it is dismissed', stillShown)
  await ctxC.close()

  // ...and a shared project of the user's own opens as last saved, view only, with the saved copy left whole
  const ctxD = await browser.newContext()
  await ctxD.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  const d = await ctxD.newPage()
  const ids = () => d.evaluate(() => window.__oip.store.getState().scene.parts.map((p) => p.id))
  await d.goto(APP_URL, { timeout: LOAD_MS })
  await waitForApp(d)
  await d.evaluate((room) => {
    const store = window.__oip.store
    const scene = store.getState().scene
    store.commit('Add', { ...scene, parts: [...scene.parts, { id: 'mine_1', type: 'group', position: [0, 0, 0], rotationY: 0, params: {} }] })
    store.flushAutosave()
    const docId = localStorage.getItem('oip-web/document-id')
    return import('/src/editor/project/sharedProject.ts').then((m) => m.noteSharedProject({ docId, room, project: 'Mine', server: null }))
  }, editSecret(`verify-code-trust-own-${RUN}`))
  await sleep(2000)
  await d.evaluate(() => localStorage.setItem('oip-web/no-lockdown', '1'))
  await d.goto(APP_URL, { timeout: LOAD_MS })
  await waitForApp(d)
  await sleep(2000)
  const readOnly = await d.evaluate(() => window.__oip.store.getState().readOnly)
  check("the user's own shared project opens as last saved, view only", readOnly && (await ids()).includes('mine_1'), JSON.stringify(await ids()))
  await d.evaluate(() => import('/src/editor/project/sharedProject.ts').then((m) => m.forgetSharedProject(m.sharedProjectOf(localStorage.getItem('oip-web/document-id')).room)))
  await d.goto(APP_URL, { timeout: LOAD_MS })
  await waitForApp(d)
  await sleep(1500)
  check('...and opening it that way took nothing from the saved copy', (await ids()).includes('mine_1'), JSON.stringify(await ids()))
  await ctxD.close()

  // the author reopening the room
  await a.reload({ timeout: LOAD_MS })
  await waitForApp(a)
  await joined(a)
  await sleep(1500)
  check("the author reopening the room is shown nothing about its own code", await shownNothing(a))
} catch (e) {
  failures++
  console.log(`FAIL  threw: ${e?.stack ?? e}`)
  for (const [tag, page] of [['A', a], ['B', b]]) {
    if (!page) continue
    // raced against a timer: a page whose main thread is stuck never answers an evaluate
    const state = await Promise.race([
      page.evaluate(() => ({
        url: location.search,
        parts: window.__oip?.store?.getState().scene.parts.map((p) => p.id),
        notice: window.__oip?.store?.getState().saveNotice,
      })),
      sleep(60000).then(() => 'no answer in 60 s (main thread stuck)'),
    ]).catch((err) => `unreadable: ${err.message}`)
    console.log(`      ${tag}: ${JSON.stringify(state)}`)
  }
} finally {
  await browser.close().catch(() => {})
  vite.kill()
  // spawned with shell:true, so on Windows collab.kill() reaps only the cmd.exe wrapper and the server keeps its port
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(collab.pid), '/T', '/F'], { stdio: 'ignore' })
  else collab.kill()
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
