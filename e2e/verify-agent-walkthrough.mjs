// Verify the agent's walkthrough (src/editor/tutorial/walkthrough.ts, docs/project-tutorials.md "Walkthroughs"):
//   - show_walkthrough puts the steps in the Lesson panel, in a project that keeps no tutorial
//   - a placed-part step rings the part in the viewport, and a program-text step rings the program's line
//   - get_context says which step the person is on, and how the walkthrough ended
//   - the project keeps nothing: no tutorial, no remembered run, and a reload shows none
//   - a second walkthrough replaces the first from its first step
//   - in the narrow layout (a small window) it shows on the floating card, with the ring on the part
// The desktop bridge (preload.cjs window.oipAgent) is stood in for by a page script, as in verify-agent-review.mjs.
// Uses the demo project. Run: node e2e/verify-agent-walkthrough.mjs [--headed]
/* global process, console, window, localStorage, document */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'

const { url: BASE, vite } = await startServer()
const HEADED = process.argv.includes('--headed')
const SHOT = process.argv.includes('--shot')

let failures = 0
const check = (name, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

function fakeAgentBridge() {
  const bridge = { tools: null, onCall: null, replies: new Map(), next: 1 }
  window.__agentBridge = bridge
  window.oipAgent = {
    serve: (tools) => (bridge.tools = tools),
    onCall: (cb) => ((bridge.onCall = cb), () => (bridge.onCall = null)),
    reply: (id, r) => bridge.replies.get(id)?.(r),
  }
  window.__agentCall = (name, args) =>
    new Promise((resolve) => {
      const id = bridge.next++
      bridge.replies.set(id, (r) => resolve(r.ok ? { ok: true, value: JSON.parse(r.text) } : r))
      bridge.onCall({ id, name, args })
    })
}

const browser = await chromium.launch({ headless: !HEADED })
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  await page.addInitScript(fakeAgentBridge)
  await page.addInitScript(() => {
    try {
      localStorage.setItem('oip-web/tutorial-done', '1')
    } catch {
      /* storage disabled: the tour just shows up */
    }
  })
  const boot = async () => {
    await page.goto(`${BASE}?scene=demo`)
    await page.waitForFunction(() => !!(window.__oip?.controller && window.__agentBridge?.tools && window.__oip.store.getState().scene.parts.length > 0), null, { timeout: 60000 })
    await page.waitForFunction(() => !window.__oip.assetsBusy(), null, { timeout: 120000 })
  }
  await boot()
  const call = (name, args = {}) => page.evaluate(([n, a]) => window.__agentCall(n, a), [name, args])
  const walk = async () => (await call('get_context')).value?.walkthrough

  // what to point at: a named placed part, and a line of the program
  const { partName, line, tutorialsBefore } = await page.evaluate(() => {
    const s = window.__oip.store.getState()
    const part = s.scene.parts.find((p) => p.name && p.type === 'part')
    const code = s.stProgram.split('\n').map((l) => l.trim()).find((l) => /:=/.test(l) && !l.startsWith('(*') && !l.startsWith('//'))
    return { partName: part?.name ?? null, line: code ? code.replace(/;$/, '') : null, tutorialsBefore: s.tutorialCount }
  })
  check('the demo has a named part and a program line to point at', partName !== null && line !== null, `${partName} / ${line}`)

  const steps = [
    { title: 'This part', text: `[This one](part:${partName}) is where it starts.`, spotlight: { place: 'placed-part', name: partName, label: 'Here' }, view: { parts: [partName] }, dim: false },
    { title: 'This line', text: `The program sets it here:\n\n${line};`, spotlight: { place: 'program-text', text: line } },
    { title: 'Done', text: 'That is the whole path.' },
  ]
  const shown = await call('show_walkthrough', { title: 'How it starts', steps })
  check('show_walkthrough is accepted', shown.ok && shown.value.steps === 3, JSON.stringify(shown))
  check('it warns of nothing the demo lacks', shown.ok && shown.value.warnings === undefined, JSON.stringify(shown.value?.warnings))

  await page.waitForSelector('[data-testid="lesson-panel"][data-lesson="~walkthrough"]', { timeout: 15000 }).catch(() => {})
  const panel = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="lesson-panel"]')
    return el ? { lesson: el.getAttribute('data-lesson'), step: el.getAttribute('data-lesson-step'), title: el.querySelector('.lesson-title')?.textContent } : null
  })
  check('the Lesson panel shows the walkthrough from its first step', panel?.lesson === '~walkthrough' && panel.step === '0' && panel.title === 'How it starts', JSON.stringify(panel))

  await page.waitForSelector('.tut-place-marker', { timeout: 5000 }).catch(() => {})
  const marker = await page.evaluate(() => document.querySelector('.tut-place-marker .tut-place-label')?.textContent ?? null)
  check('the placed-part step rings the part with its caption', marker === 'Here', String(marker))
  if (SHOT) await page.screenshot({ path: 'e2e/_shot-walkthrough-1.png' })

  let ctx = await walk()
  check('get_context says the person is on step 1', ctx?.showing === true && ctx.step === 1 && ctx.of === 3 && ctx.stepTitle === 'This part', JSON.stringify(ctx))

  await page.click('[data-testid="lesson-panel"] [data-testid="tutorial-cta"]')
  await page.waitForSelector('[data-testid="lesson-panel"][data-lesson-step="1"]', { timeout: 5000 }).catch(() => {})
  // the PLC panel may sit behind another tab: then its tab is ringed instead. Either way a ring is drawn.
  await page.waitForSelector('.tut-spotlight', { timeout: 5000 }).catch(() => {})
  check('the program-text step rings something', (await page.locator('.tut-spotlight').count()) > 0)
  if (SHOT) await page.screenshot({ path: 'e2e/_shot-walkthrough-2.png' })
  ctx = await walk()
  check('get_context follows the person to step 2', ctx?.step === 2 && ctx.stepTitle === 'This line', JSON.stringify(ctx))

  // a second walkthrough replaces the first, from its top
  await call('show_walkthrough', { title: 'Another', steps: [{ title: 'Only', text: 'One step.' }, { title: 'End', text: 'Two.' }] })
  await page.waitForFunction(() => document.querySelector('[data-testid="lesson-panel"] .lesson-title')?.textContent === 'Another', null, { timeout: 5000 }).catch(() => {})
  ctx = await walk()
  check('a second walkthrough replaces the first from its first step', ctx?.title === 'Another' && ctx.step === 1, JSON.stringify(ctx))

  // Close ends it, and the agent learns where
  await page.click('[data-testid="lesson-panel"] .lesson-end button:first-child')
  await page.waitForFunction(() => !document.querySelector('[data-lesson="~walkthrough"]'), null, { timeout: 5000 }).catch(() => {})
  ctx = await walk()
  check('closing it tells get_context it was closed on step 1', ctx?.showing === false && ctx.ended === 'closed' && ctx.onStep === 1, JSON.stringify(ctx))
  const kept = await page.evaluate(() => ({
    tutorials: window.__oip.store.getState().tutorialCount,
    run: localStorage.getItem('oip-web/project-tutorial-run'),
    panel: !!document.querySelector('[data-testid="lesson-panel"]'),
  }))
  check('the project keeps no tutorial and no run', kept.tutorials === tutorialsBefore && kept.run === null, JSON.stringify(kept))
  if (tutorialsBefore === 0) check('the Lesson panel leaves with it', !kept.panel)

  // finishing a walkthrough says so
  await call('show_walkthrough', { title: 'Short', steps: [{ title: 'One', text: 'Only step.' }] })
  await page.waitForSelector('[data-testid="lesson-panel"][data-lesson="~walkthrough"] [data-testid="tutorial-cta"]', { timeout: 5000 }).catch(() => {})
  await page.click('[data-testid="lesson-panel"] [data-testid="tutorial-cta"]')
  await page.waitForFunction(() => !document.querySelector('[data-lesson="~walkthrough"]'), null, { timeout: 5000 }).catch(() => {})
  ctx = await walk()
  check('going through every step tells get_context it was finished', ctx?.ended === 'finished' && ctx.onStep === 1, JSON.stringify(ctx))

  // a reload drops one that was showing
  await call('show_walkthrough', { title: 'Before reload', steps })
  await page.waitForSelector('[data-lesson="~walkthrough"]', { timeout: 5000 }).catch(() => {})
  await boot()
  check('a reload shows no walkthrough', (await page.locator('[data-lesson="~walkthrough"]').count()) === 0 && (await walk()) === null)

  // a small window is in the phone layout: no docks, so the step shows on the card, and the part is still ringed
  await page.setViewportSize({ width: 540, height: 734 })
  await page.waitForSelector('.mobile-tabbar')
  const narrow = await call('show_walkthrough', { title: 'Narrow', steps: [steps[0], steps[2]] })
  check('show_walkthrough is accepted in the narrow layout', narrow.ok, JSON.stringify(narrow))
  await page.waitForSelector('.tut-card .tut-title', { timeout: 5000 }).catch(() => {})
  await page.waitForSelector('.tut-place-marker', { timeout: 5000 }).catch(() => {})
  const card = await page.evaluate(() => {
    const el = document.querySelector('.tut-card')
    const r = el?.getBoundingClientRect()
    return el ? { title: el.querySelector('.tut-title')?.textContent, inWindow: r.left >= 0 && r.right <= window.innerWidth && r.bottom <= (document.querySelector('.mobile-tabbar')?.getBoundingClientRect().top ?? 0), dim: !!document.querySelector('.tut-dim'), marker: document.querySelector('.tut-place-marker .tut-place-label')?.textContent ?? null } : null
  })
  check('the narrow layout shows the step on a card above the panel bar, undimmed, with the part ringed', card?.title === 'This part' && card.inWindow && !card.dim && card.marker === 'Here', JSON.stringify(card))
  if (SHOT) await page.screenshot({ path: 'e2e/_shot-walkthrough-narrow.png' })
  await page.click('.tut-card [data-testid="tutorial-cta"]')
  await page.waitForFunction(() => document.querySelector('.tut-card .tut-title')?.textContent === 'Done', null, { timeout: 5000 }).catch(() => {})
  ctx = await walk()
  check('Continue on the card moves it on', ctx?.step === 2, JSON.stringify(ctx))

  // Record an actual drop so the target is tied to an event, independent of the run speed.
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.goto(BASE)
  await page.waitForFunction(() => window.__agentBridge?.tools && window.__oip?.controller && !!window.__oip.getPackage?.('oip.box-spawner') && !!window.__oip.getPackage('oip.roller-conveyor'))
  await page.evaluate(() => {
    const { store, getPackage } = window.__oip
    store.loadScene({ version: 4, packages: [getPackage('oip.roller-conveyor'), getPackage('oip.box-spawner')], parts: [
      { id: 'belt', type: 'part', packageId: 'oip.roller-conveyor', name: 'Line', position: [0, 0.45, 0], rotationY: 0, params: { length: 4 } },
      { id: 'infeed', type: 'part', packageId: 'oip.box-spawner', name: 'Infeed', position: [-1.5, 1, 0], rotationY: 0, params: { boxesPerMinute: 30 } },
    ] })
  })
  const target = { when: 'replayAt', event: 'dropped', offset: -1 }
  const review = await call('show_walkthrough', { title: 'Trace a drop', steps: [
    { title: 'Find the drop', text: 'Review one second before the first drop.', spotlight: 'record' },
    { title: 'Before impact', text: 'Check the timeline.', run: target, spotlight: 'replay-timeline' },
    { title: 'Return', text: 'Choose Live.', spotlight: 'replay-live', advance: { when: 'replayLive' } },
    { title: 'Done', text: 'The line stays paused.' },
  ] })
  check('walkthrough accepts an event-relative time', review.ok, JSON.stringify(review))
  const lesson = page.locator('[data-testid="lesson-panel"]')
  const press = () => lesson.locator('[data-testid="tutorial-cta"]').click()
  await press()
  await lesson.locator('[data-testid="tutorial-waiting"]').waitFor()
  check('without samples a seek stays on its step and offers Skip', (await walk()).step === 1 && await lesson.locator('[data-testid="tutorial-skip-step"]').isVisible())
  await page.click('.run-button.play')
  await page.waitForFunction(() => window.__oip.controller.sim.flowFacts.shown().some(f => f.kind === 'dropped'), null, { timeout: 60000 })
  check('the event alone never pauses or seeks', await page.evaluate(() => !window.__oip.store.getState().paused && !window.__oip.controller.recording.preview))
  await press()
  await page.waitForSelector('[data-lesson-step="1"]')
  check('the press pauses and seeks one second before the drop', await page.evaluate(() => {
    const { controller, store } = window.__oip
    return store.getState().paused && controller.recording.preview !== null &&
      Math.abs(controller.recording.time - (controller.sim.flowFacts.shown().find(f => f.kind === 'dropped').t - 1)) < 0.001
  }))
  await press()
  await lesson.locator('[data-testid="tutorial-waiting"]').waitFor()
  await page.locator('.rec-live').click()
  await page.waitForSelector('[data-lesson-step="3"]')
  check('Live advances the lesson and keeps the simulation paused', await page.evaluate(() => window.__oip.store.getState().paused && !window.__oip.controller.recording.preview))
} finally {
  await browser.close()
  vite.kill()
}
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
