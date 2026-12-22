// The website's Open in Desktop App, from the button's own code to the desktop window: a project handed over at launch,
// then links that reach the app while it runs. The system's part, which starts the app with the link, is left out.
/* global URL, window, location, HTMLAnchorElement, dispatchEvent, Event */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { chromium } from 'playwright'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { startCollabServer } from './_collabServer.mjs'
import { docNameFor, markSeeder } from './_collabRoom.mjs'
import { openNative } from './_native-window.mjs'
import { ownSpawn, spawnedPids } from './_procs.mjs'
import { startServer } from './_server.mjs'

const dir = resolve('e2e/out/native-links')
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })
const collab = await startCollabServer()
const { url, vite } = await startServer()
const web = await chromium.launch()
const site = `${url}?server=${encodeURIComponent(collab.url)}`
let app
const ready = page => page.waitForFunction(() => window.__oip?.store?.getState().projectName, null, { timeout: 40000 })
const named = (page, name) => page.waitForFunction(n => window.__oip?.store.getState().projectName === n, name, { timeout: 45000 })
const joined = (page, id) => page.waitForFunction(i => window.__oip?.store.getState().scene.parts.some(p => p.id === i), id, { timeout: 45000 })

/** Press the button in a browser tab, and take the link that the browser would give to the system. */
const press = page => page.evaluate(async () => {
  let link
  HTMLAnchorElement.prototype.click = function () { link = this.href }
  const { openInDesktopApp } = await import('/src/editor/desktop/desktopLink.ts')
  openInDesktopApp(window.__oip.store)
  dispatchEvent(new Event('blur'))
  return link
})
/** Start the app again with a link, as the system does. It hands the link to the first one and ends. */
async function second(...args) {
  const child = ownSpawn(exe, ['--bench', dir, ...args], { windowsHide: true, stdio: 'ignore',
    env: { ...process.env, OIP_BENCH_PROFILE: `profile-${app.child.pid}` } })
  child.on('exit', () => spawnedPids.delete(child.pid))
  const [code] = await once(child, 'exit')
  return { code, error: join(dir, `error-${child.pid}`) }
}

try {
  const solo = await web.newPage()
  await solo.goto(site)
  await ready(solo)
  await solo.evaluate(() => window.__oip.store.renameProject('From the browser'))
  const handoff = await press(solo)
  assert.match(handoff, /^openindustry:\/\/open\?handoff=e-/)

  app = await openNative({ dir, exe, size: { width: 1440, height: 960 }, link: handoff })
  const { page } = app
  await named(page, 'From the browser')
  assert.match(readFileSync(join(dir, 'asked.txt'), 'utf8'), /Open "From the browser" from your browser\?/)
  assert.ok(!page.url().includes('handoff'), 'a reload would ask for the project again')

  const room = `e-${randomUUID()}`
  const shared = await web.newPage()
  await markSeeder(shared, room)
  await shared.goto(`${site}&room=${room}`)
  await ready(shared)
  const part = 'from-the-browser'
  await shared.evaluate(id => {
    const { store } = window.__oip
    const { scene } = store.getState()
    store.commit('Add part', { ...scene, parts: [...scene.parts, { id, type: 'group', position: [1, 0.75, 0], rotationY: 0, params: {} }] })
  }, part)
  const edit = await press(shared)
  assert.match(edit, new RegExp(`^openindustry://open\\?room=${room}&server=`))

  // An edit made just before the link has to be there afterwards.
  await page.evaluate(() => { window.__oip.store.renameProject('Edited last'); window.before = true })
  assert.equal((await second(edit)).code, 0)
  await joined(page, part)
  assert.equal(new URL(page.url()).searchParams.get('room'), room)
  const kept = await page.evaluate(async () => {
    const ask = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
    const db = await ask(window.indexedDB.open('oip-web'))
    return (await ask(db.transaction('docIndex').objectStore('docIndex').getAll())).map(row => row.name)
  })
  assert.ok(kept.includes('Edited last'), 'the open project lost its last edit: ' + kept)

  // The same shared project and a link that Share never made leave the editor as it is.
  await page.evaluate(() => { window.stays = true })
  for (const link of [edit, 'openindustry://open?room=legacy']) {
    assert.equal((await second(link)).code, 0, link)
  }
  // A page must not add options to the program through its link, even ones that it takes.
  const extra = await second(`openindustry://open?room=${docNameFor(room)}`, '--width', '900')
  assert.equal(extra.code, 1)
  assert.match(readFileSync(extra.error, 'utf8'), /last argument/)
  await page.waitForTimeout(1500)
  assert.ok(await page.evaluate(() => window.stays), 'a link that changes nothing loaded the editor again')

  // A link to look at a project opens it read-only.
  assert.equal((await second(`openindustry://open?room=${docNameFor(room)}&view=1&server=${encodeURIComponent(collab.url)}`)).code, 0)
  await page.waitForFunction(() => location.search.includes('view=1') && window.__oip?.store.getState().readOnly, null, { timeout: 45000 })
  await joined(page, part)

  const ended = once(app.child, 'exit')
  await page.evaluate(() => { window.__oipNative.window.close() }).catch(() => {})
  assert.equal((await ended)[0], 0)
  assert.ok(existsSync(join(dir, `profile-${app.child.pid}`)))
  console.log('PASS Open in Desktop App hands over a project, joins a shared one and refuses the rest')
} finally {
  if (app && spawnedPids.has(app.child.pid)) app.child.kill()
  await web.close()
  vite.kill()
  collab.kill()
}
