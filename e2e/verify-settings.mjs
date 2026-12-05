// The Settings dialog (src/editor/components/SettingsOverlay.tsx).
//
// The app carries ~24 stored preferences and twenty-odd URL flags, and without this dialog several
// features are reachable only by typing a flag. So the assertion that matters here is not "a checkbox
// moved" but "the thing it controls reached the screen, from the dialog, and was still there after a
// reload", checked through the Performance read-out, the one live switch in the Graphics group.
// (A line's throughput numbers are the despawner's own read-out, per sink; see examples/parts/despawner.)
//
// The graphics rows fail differently: both are resolved once at module load (a live shadow-map resize
// destroys a texture that recorded WebGPU bundles hold by handle; see render/quality.ts), so a control
// that changed them with no feedback would just appear broken. This checks that the dialog says when
// the change applies, and that the choice is persisted for the next load. For the same reason the
// viewport toolbar has no Graphics popover.
//
// Run: node e2e/verify-settings.mjs
/* global process, console, window, document, localStorage */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'
import fs from 'node:fs'

const { url, vite } = await startServer()

let failures = 0
function expect(cond, msg) {
  if (cond) console.log('  ok:', msg)
  else {
    failures++
    console.error('  FAIL:', msg)
  }
}

const dialogUp = (page, want) =>
  page
    .waitForFunction((w) => !!document.querySelector('[data-shortcuts-overlay]') === w, want, { timeout: 8000, polling: 100 })
    .then(() => true)
    .catch(() => false)

// select a category by its sidebar tab; returns its panel
const go = async (page, c) => {
  await page.locator(`[role="tab"][data-category="${c}"]`).click()
  return page.locator(`.settings-category[data-category="${c}"]`)
}

const tabOf = (page) => page.evaluate(() => document.querySelector('[data-shortcuts-overlay]')?.dataset.settingsTab ?? null)

async function open(page) {
  await page.keyboard.press('Control+Shift+P')
  await page.waitForFunction(() => !!document.querySelector('.palette'), { timeout: 8000, polling: 100 })
  await page.locator('.palette-input').fill('settings', { force: true })
  await page.waitForTimeout(200)
  await page.keyboard.press('Enter')
  await dialogUp(page, true)
}

const browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-webgpu'] })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  // the tour captures the keyboard on a fresh profile and would consume the chord (see verify-keymap)
  await page.addInitScript(() => {
    try {
      localStorage.setItem('oip-web/tutorial-done', '1')
    } catch {
      /* private-mode storage */
    }
  })
  await page.goto(`${url}?scene=demo`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !!(window.__oip && window.__oip.store && window.__oip.controller), { timeout: 60000 })

  // ── the two ways to open it, and which tab each opens on ───────────────────────────────────────
  await open(page)
  expect((await tabOf(page)) === 'preferences', 'the Settings command opens on Preferences')
  const cats = await page.locator('[role="tablist"] [role="tab"]').allInnerTexts()
  expect(cats.length >= 7 && cats.includes('General') && cats.includes('Graphics') && cats.includes('Keyboard'), `the sidebar lists the categories (${cats.join(', ')})`)
  expect((await page.locator('[role="tab"][aria-selected="true"]').count()) === 1, 'exactly one is selected')
  const shown = await page.locator('.settings-category:not([hidden])').count()
  expect(shown === 1, `only the selected category shows (${shown})`)
  // a fixed window: only the pane's body scrolls, however long the category
  await go(page, 'graphics')
  const h0 = await page.locator('.settings-window').evaluate((el) => el.getBoundingClientRect().height)
  await go(page, 'general')
  const h1 = await page.locator('.settings-window').evaluate((el) => el.getBoundingClientRect().height)
  expect(Math.abs(h0 - h1) < 1, `the window height does not change between categories (${h0} / ${h1})`)
  const sc = await page.evaluate(() => {
    const body = document.querySelector('.settings-body')
    const win = document.querySelector('.settings-window')
    return { bodyScrolls: body.scrollHeight > body.clientHeight, winScrolls: win.scrollHeight > win.clientHeight + 1, pageScrolls: document.documentElement.scrollHeight > window.innerHeight }
  })
  await go(page, 'keyboard')
  const kb = await page.evaluate(() => {
    const body = document.querySelector('.settings-body')
    return { bodyScrolls: body.scrollHeight > body.clientHeight, winScrolls: document.querySelector('.settings-window').scrollHeight > document.querySelector('.settings-window').clientHeight + 1 }
  })
  expect(kb.bodyScrolls && !kb.winScrolls && !sc.pageScrolls, `in the long Keyboard category only the pane scrolls (pane ${kb.bodyScrolls}, window ${kb.winScrolls}, page ${sc.pageScrolls})`)
  // search filters rows across categories
  const search = page.locator('[data-testid="settings-search"]')
  await search.fill('shadow')
  await page.waitForTimeout(200)
  const hit = await page.locator('.settings-body.searching .setting-row:visible').count()
  expect(hit >= 1 && hit < 6, `the search narrows the rows (${hit} shown for "shadow")`)
  expect((await page.locator('.settings-body .setting-row:visible', { hasText: 'Shadow detail' }).count()) === 1, 'and finds the Graphics row by its label')
  // shortcut matches use the pane's full width, not half of the two-column table
  await search.fill('undo')
  await page.waitForTimeout(200)
  const wide = await page.evaluate(() => {
    const row = document.querySelector('.settings-body.searching .shortcut-row')
    const body = document.querySelector('.settings-body')
    if (!row) return null
    return { row: row.getBoundingClientRect().width, body: body.clientWidth }
  })
  expect(!!wide && wide.row > wide.body * 0.8, `a shortcut match spans the pane (${wide && Math.round(wide.row)} of ${wide && wide.body} px)`)
  fs.mkdirSync('e2e/out', { recursive: true })
  await page.locator('.settings-window').screenshot({ path: 'e2e/out/settings-search-zoom-light.png' })
  await search.fill('zzqqxx')
  await page.waitForTimeout(150)
  expect((await page.locator('.settings-empty').count()) === 1, 'a query that matches nothing says so')
  await search.fill('')
  await page.waitForTimeout(150)
  expect((await page.locator('.settings-body.searching').count()) === 0, 'clearing the search restores the category view')
  await page.keyboard.press('Escape')
  await dialogUp(page, false)

  await page.keyboard.press('Shift+/')
  expect(await dialogUp(page, true), 'the ? chord still opens the same dialog')
  expect((await tabOf(page)) === 'shortcuts', 'and lands on Keyboard, because ? is a question about the keys')
  expect((await page.locator('.shortcut-row').count()) > 30, 'the keyboard table is intact')
  await go(page, 'general')
  expect((await tabOf(page)) === 'preferences', 'the categories switch')

  // ── a live switch: it writes, persists, and reaches the screen ──────────────────────────────────
  expect(!(await page.evaluate(() => window.__oip.store.getState().showStats)), 'baseline: the performance read-out is off')
  await (await go(page, 'graphics')).locator('.setting-row', { hasText: 'Performance read-out' }).locator('.setting-switch input').click({ force: true })
  await page.waitForTimeout(150)
  expect(await page.evaluate(() => window.__oip.store.getState().showStats), 'the switch turns it on')
  expect((await page.evaluate(() => localStorage.getItem('oip-web/showstats'))) === 'true', 'and persists it')
  await page.keyboard.press('Escape')
  await dialogUp(page, false)

  const statsUp = await page
    .waitForFunction(() => !!document.querySelector('.stats-overlay'), { timeout: 20000, polling: 200 })
    .then(() => true)
    .catch(() => false)
  expect(statsUp, 'the read-out appears in the viewport')
  const statsText = statsUp ? await page.locator('.stats-overlay').innerText() : ''
  expect(/\d/.test(statsText), `and carries live numbers (${JSON.stringify(statsText.replace(/\n/g, ' ').slice(0, 60))})`)

  // ── graphics: persisted, and clear about when it applies ──────────────────────────────────────
  await open(page)
  const gfx = await go(page, 'graphics')
  expect((await gfx.locator('.settings-note').count()) === 0, 'no reload note before anything changes')
  await gfx.locator('.setting-row', { hasText: 'Quality' }).locator('.setting-select').selectOption('mobile')
  await page.waitForTimeout(200)
  expect(
    (await page.evaluate(() => localStorage.getItem('oip-web/graphics-tier'))) === 'mobile',
    'the quality choice is persisted for the next load',
  )
  const note = await gfx.locator('.settings-note').innerText().catch(() => '')
  expect(/next load/i.test(note), `and the dialog says when it applies (${JSON.stringify(note.replace(/\n/g, ' '))})`)
  expect((await gfx.locator('.settings-note-action').count()) === 1, 'with a way to reload now')

  await gfx.locator('.setting-row', { hasText: 'Shadow detail' }).locator('.setting-select').selectOption('high')
  await page.waitForTimeout(200)
  expect(
    (await page.evaluate(() => localStorage.getItem('oip-web/shadowquality'))) === 'high',
    'shadow detail persists too - setShadowQualityPref finally has a caller',
  )
  // the renderer: the way to turn off WebGPU on a surface with no address bar to type ?nowebgpu into
  const rendererHint = await gfx.locator('.setting-row', { hasText: 'Renderer' }).locator('.setting-hint').innerText()
  expect(/this window runs (WebGPU|WebGL)/.test(rendererHint), `the renderer row says what this window runs (${JSON.stringify(rendererHint)})`)
  await page.locator('[data-testid="setting-renderer"]').selectOption('webgl')
  await page.waitForTimeout(200)
  expect((await page.evaluate(() => localStorage.getItem('oip-web/renderer'))) === 'webgl', 'a WebGL-only choice is persisted')

  // putting quality back to Automatic clears the key rather than storing a third state
  await gfx.locator('.setting-row', { hasText: 'Quality' }).locator('.setting-select').selectOption('auto')
  await page.waitForTimeout(200)
  expect(
    (await page.evaluate(() => localStorage.getItem('oip-web/graphics-tier'))) === null,
    'and Automatic clears the override rather than storing one',
  )

  // ── live editing: the name, and taking back the allowed programs ───────────────────────────────
  await go(page, 'collaboration')
  expect((await page.locator('[data-testid="setting-forget-allowed"]').count()) === 0, 'with no allowed programs stored, their row is not shown')
  await page.keyboard.press('Escape')
  await dialogUp(page, false)
  await page.evaluate(() => localStorage.setItem('oip-web/allowed-modules', JSON.stringify(['r-a:k1', 'r-b:k2', 'own:k3'])))
  await open(page)
  await go(page, 'collaboration')
  const nameInput = page.locator('[data-testid="setting-display-name"]')
  await nameInput.fill('Line tester')
  expect((await page.evaluate(() => localStorage.getItem('oip-web/display-name'))) === 'Line tester', 'the name field saves your name')
  expect(await dialogUp(page, true), 'and typing in it leaves the dialog open')
  const allowedRow = page.locator('.setting-row', { hasText: 'Compiled programs allowed' })
  const allowedHint = await allowedRow.locator('.setting-hint').innerText()
  expect(/^2 programs/.test(allowedHint), `the allowed programs are counted, and not the user's own (${JSON.stringify(allowedHint)})`)
  await page.locator('[data-testid="setting-forget-allowed"]').click({ force: true })
  expect((await page.evaluate(() => localStorage.getItem('oip-web/allowed-modules'))) === '["own:k3"]', 'Forget all clears every Allow, and keeps what this browser put there')
  expect(await page.locator('[data-testid="setting-forget-allowed"]').isDisabled(), 'and the button greys out with nothing left')
  await page.keyboard.press('Escape')
  await dialogUp(page, false)

  // ── survives a reload ───────────────────────────────────────────────────────────────────────────
  await page.reload()
  await page.waitForFunction(() => !!(window.__oip && window.__oip.store), { timeout: 60000 })
  expect(await page.evaluate(() => window.__oip.store.getState().showStats), 'the read-out preference survives a reload')
  await open(page)
  const gfx2 = await go(page, 'graphics')
  const shadowAfter = await gfx2.locator('.setting-row', { hasText: 'Shadow detail' }).locator('.setting-select').inputValue()
  expect(shadowAfter === 'high', `and the dialog reopens showing the stored graphics choice (${shadowAfter})`)
  await go(page, 'collaboration')
  const nameAfter = await page.locator('[data-testid="setting-display-name"]').inputValue()
  expect(nameAfter === 'Line tester', `and your name (${JSON.stringify(nameAfter)})`)
  await go(page, 'graphics')
  const rendererAfter = await page.locator('[data-testid="setting-renderer"]').inputValue()
  const rendererHintAfter = await gfx2.locator('.setting-row', { hasText: 'Renderer' }).locator('.setting-hint').innerText()
  expect(rendererAfter === 'webgl' && /runs WebGL/.test(rendererHintAfter), `and the WebGL-only choice, which the reload honoured (${JSON.stringify(rendererHintAfter)})`)
  await page.locator('[data-testid="setting-renderer"]').selectOption('auto')
  await page.waitForTimeout(200)
  expect((await page.evaluate(() => localStorage.getItem('oip-web/renderer'))) === null, 'and Automatic clears it')
  await page.close()

  // ── the mobile layout: the bar drops the Settings button, so the "⋯" menu is the way in ─────────
  // Without it a touch device cannot reach the Graphics rows or read which build it runs.
  for (const [name, width, height] of [
    ['phone', 390, 844],
    ['narrow phone', 320, 640],
    ['tablet', 700, 900],
  ]) {
    const touch = await browser.newPage({ viewport: { width, height } })
    await touch.addInitScript(() => {
      try {
        localStorage.setItem('oip-web/tutorial-done', '1')
      } catch {
        /* private-mode storage */
      }
    })
    await touch.goto(`${url}?scene=demo`, { waitUntil: 'domcontentloaded' })
    await touch.waitForFunction(() => !!(window.__oip && window.__oip.store && window.__oip.controller), { timeout: 60000 })
    await touch.waitForFunction(() => !!document.querySelector('.app.mobile'), { timeout: 8000 })
    const barButton = await touch.evaluate(() => (document.querySelector('.settings-button')?.getBoundingClientRect().width ?? 0) > 0)
    expect(!barButton, `${name}: the bar has no Settings button`)
    await touch.evaluate(() => document.querySelector('.overflow-button').click())
    await touch.waitForFunction(() => !!document.querySelector('[data-testid="overflow-settings"]'), { timeout: 8000 })
    const items = await touch.evaluate(() =>
      [...document.querySelectorAll('.toolbar-overflow [role="menuitem"]')]
        .filter((i) => i.getBoundingClientRect().width > 0)
        .map((i) => i.textContent.trim()),
    )
    expect(items.length === (width <= 560 ? 2 : 1), `${name}: the "⋯" menu lists ${items.join(' | ')}`)
    await touch.evaluate(() => document.querySelector('[data-testid="overflow-settings"]').click())
    expect(await dialogUp(touch, true), `${name}: its Settings item opens the dialog`)
    expect((await tabOf(touch)) === 'preferences', `${name}: on Preferences`)
    expect(await touch.evaluate(() => !document.querySelector('.overflow-popover:not(.project-popover)')), `${name}: and the menu closes`)
    // below 720px the categories are a strip above the pane, scrolling sideways
    await go(touch, 'about')
    const fit = await touch.evaluate(() => {
      const stamp = document.querySelector('[data-testid="settings-build"]').getBoundingClientRect()
      const dialog = document.querySelector('.settings-window').getBoundingClientRect()
      const strip = document.querySelector('.settings-tabs').getBoundingClientRect()
      return {
        text: document.querySelector('[data-testid="settings-build"]').textContent,
        inside: stamp.left >= dialog.left && stamp.right <= dialog.right && dialog.right <= window.innerWidth && dialog.left >= 0,
        // the build stamp is on About, so the strip and the stamp are not on screen together
        strip: { width: strip.width, height: strip.height, row: strip.width > strip.height * 2, inside: strip.left >= dialog.left - 1 && strip.right <= dialog.right + 1 },
        scrolls: document.documentElement.scrollWidth > window.innerWidth,
      }
    })
    expect(/build \S+/i.test(fit.text), `${name}: the build stamp reads ${JSON.stringify(fit.text)}`)
    expect(fit.inside, `${name}: and sits inside the dialog, which sits inside the screen`)
    expect(fit.strip.row && fit.strip.inside, `${name}: the categories are a strip above the pane (${Math.round(fit.strip.width)}x${Math.round(fit.strip.height)}) inside the dialog`)
    expect(!fit.scrolls, `${name}: and the page does not scroll sideways`)
    await touch.close()
  }
} finally {
  await browser.close()
  vite.kill()
}

console.log(failures === 0 ? '\nPASS verify-settings' : `\nFAIL verify-settings (${failures})`)
process.exit(failures === 0 ? 0 : 1)
