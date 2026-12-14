// Verifies that a run's flow facts (src/core/flow/flowFacts.ts) reach the main thread, end to end in a real browser: the sim
// worker collects them and the client's log keeps them (core/flow/flowFactLog.ts), which get_problems reads.
//   - a box running off the end of a conveyor with nothing to catch it is a 'dropped' fact naming the conveyor
//   - facts are not problems: the Problems dock lists no row for it, and its error and warning counts do not move
//   - the log outlasts Stop, and the next Run empties it
//
// Run: node e2e/verify-flow-facts.mjs
/* global process, console, window, document, localStorage, requestAnimationFrame */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'

const { port: PORT, vite } = await startServer()

let failures = 0
function expect(cond, msg) {
  if (cond) console.log('  ok:', msg)
  else {
    failures++
    console.error('  FAIL:', msg)
  }
}

// a running conveyor (no comms: it runs at its own speed) with a spawner over its tail and nothing past its head end, so
// every box rides off the end and falls to the floor. Low (bed at 0.45 m) so a box leaves the bed and lands within the
// tracker's half-second trail, which is how a drop names the conveyor it came off (core/flow/flowFacts.ts lastOn)
const SCENE = {
  version: 4,
  parts: [
    { id: 'belt', type: 'part', packageId: 'oip.roller-conveyor', name: 'Line', position: [0, 0.45, 0], rotationY: 0, params: { length: 4 } },
    { id: 'infeed', type: 'part', packageId: 'oip.box-spawner', name: 'Infeed', position: [-1.5, 1.0, 0], rotationY: 0, params: { boxesPerMinute: 30 } },
  ],
}

const counts = (page) => page.evaluate(() => `${document.querySelector('.problems-count')?.textContent ?? '?'} | ${document.querySelector('.problems-toggle')?.textContent ?? '?'}`)
const rowCount = (page) => page.evaluate(() => document.querySelectorAll('.problems-row').length)

async function main() {
  const browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })
  try {
    const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 1280, height: 900 } })
    page.on('pageerror', (e) => {
      failures++
      console.error('  FAIL: page error:', e.message)
    })
    await page.addInitScript(() => {
      try {
        localStorage.clear()
        localStorage.setItem('oip-web/tutorial-done', '1')
      } catch {
        /* private-mode storage: harmless here */
      }
    })
    await page.goto(`http://localhost:${PORT}/app/`)
    await page.waitForFunction(() => !!(window.__oip && window.__oip.store && window.__oip.controller), null, { timeout: 120000 })
    await page.waitForFunction(() => !!window.__oip.getPackage?.('oip.roller-conveyor') && !!window.__oip.getPackage?.('oip.box-spawner'), null, { timeout: 60000 })
    // the packages ride along: the spawner's part is not built (no box ever spawns) without its definition in the scene
    await page.evaluate((s) => window.__oip.store.loadScene({ ...s, packages: [window.__oip.getPackage('oip.roller-conveyor'), window.__oip.getPackage('oip.box-spawner')] }), SCENE)
    await page.evaluate(() => window.__oip.store.revealPanel('problems'))
    await page.waitForFunction(() => !!document.querySelector('.problems-panel'), null, { timeout: 8000 })
    const eventsTab = page.locator('[data-dock-tab="events"]')
    expect((await eventsTab.textContent()) === 'Events' && (await eventsTab.getAttribute('title')) === 'Simulation Events', 'compact tab with full tooltip')
    await eventsTab.click()
    expect(await eventsTab.getAttribute('title') === 'Hide Events', 'active tab explains how to hide Events')
    await eventsTab.click()
    expect(await eventsTab.getAttribute('title') === 'Show Events', 'collapsed tab explains how to show Events')
    await eventsTab.click()
    expect(await page.locator('.event-breaks span').count() === 0, 'no zero breakpoint pill')
    const configure = page.getByRole('button', { name: 'Configure breakpoints' })
    await configure.waitFor()
    await configure.click()
    await page.getByRole('checkbox', { name: /stalls on a running conveyor/ }).check()
    await page.getByLabel('Stall duration in seconds').fill('5')
    expect(await page.evaluate(() => window.__oip.controller.sim.flowFacts.breakpoints.stallSeconds === 5), 'empty state opens configurable stall breakpoints')
    await page.locator('.event-settings').getByText('Clear all').click()
    await page.getByRole('button', { name: 'Done', exact: true }).click()
    await page.evaluate(() => window.__oip.store.revealPanel('problems'))
    await page.locator('.problems-panel').waitFor()
    const before = await counts(page)
    const rowsBefore = await rowCount(page)

    console.log('--- run: boxes ride off the end of the conveyor ---')
    await page.evaluate(() => window.__oip.controller.run())
    // the positive signal: the client's log holds a dropped fact (no fixed wait; a box needs a few seconds to fall)
    const dropped = await page
      .waitForFunction(() => window.__oip.controller.sim.flowFacts.all().some((f) => f.kind === 'dropped'), null, { timeout: 60000 })
      .then(() => true, () => false)
    expect(dropped, 'the run collected a dropped fact')
    const fact = await page.evaluate(() => window.__oip.controller.sim.flowFacts.all().find((f) => f.kind === 'dropped') ?? null)
    expect(fact?.part === 'belt', `it names the conveyor the box fell from (got ${JSON.stringify(fact?.part)}: ${fact?.message})`)
    expect(/fell to the floor/.test(fact?.message ?? ''), `its message is the fact as the tracker wrote it (${fact?.message})`)
    // let the dock render whatever it would for the fact before reading it
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    expect((await rowCount(page)) === rowsBefore, `the Problems dock lists no row for it (${rowsBefore} -> ${await rowCount(page)} rows)`)
    expect((await counts(page)) === before, `the error and warning counts did not move (${before} -> ${await counts(page)})`)

    await eventsTab.click()
    await page.locator('.event-row').first().click()
    expect(await page.evaluate(() => !window.__oip.store.getState().paused && !window.__oip.controller.recording.preview), 'focus leaves the run live')
    await page.locator('.event-replay:enabled').first().click()
    expect(await page.evaluate(() => window.__oip.store.getState().paused && !!window.__oip.controller.recording.preview), 'explicit replay pauses and seeks')
    const colours = await page.evaluate(() => {
      const row = document.querySelector('.event-row').cloneNode(true)
      const marker = document.querySelector('.rec-marker').cloneNode(true)
      const dot = row.querySelector('strong')
      document.querySelector('.event-scroll').append(row)
      document.querySelector('.rec-track > div').append(marker)
      try {
        return ['inside', 'through', 'dropped', 'tipped', 'lost', 'failed', 'stalled', 'flicker'].map(kind => {
          dot.dataset.kind = marker.dataset.kind = kind
          return [getComputedStyle(dot, '::before').backgroundColor, getComputedStyle(marker, '::before').backgroundColor]
        })
      } finally {
        row.remove()
        marker.remove()
      }
    })
    expect(colours.every(([a, b]) => a === b) && new Set(colours.map(([a]) => a)).size === 4, 'event dots and replay markers share four distinct colours')
    if (process.argv.includes('--shots')) {
      await page.locator('.toolbar').screenshot({ path: 'e2e/_dbg-replay.png' })
      await page.locator('.sim-events').screenshot({ path: 'e2e/_dbg-events.png' })
      await page.getByRole('button', { name: 'Recording settings' }).click()
      await page.locator('.rec-details:popover-open').screenshot({ path: 'e2e/_dbg-settings.png' })
      await page.keyboard.press('Escape')
    }
    await page.getByRole('button', { name: 'Return to live' }).click()
    await page.locator('.rec-marker[data-kind=dropped]').first().click()
    expect(await page.evaluate(() => !!window.__oip.controller.recording.preview), 'timeline marker seeks to the drop')
    await page.evaluate(() => window.__oip.store.revealPanel('problems'))
    console.log('--- stop ---')
    await page.evaluate(() => window.__oip.controller.stop())
    await page.waitForFunction(() => !window.__oip.store.getState().running, null, { timeout: 8000 })
    const kept = await page.evaluate(() => window.__oip.controller.sim.flowFacts.size)
    expect(kept > 0, `the log keeps the facts after Stop (${kept})`)

    expect(Number(await eventsTab.locator('.dock-event-count').textContent()) === kept, 'background tab counts events after Stop')
    await page.evaluate(() => window.__oip.store.revealPanel('events'))
    await page.locator('.event-row').first().click()
    expect(await page.evaluate(() => window.__oip.store.getState().selectedIds.includes('belt')), 'event selects the conveyor')
    const search = page.locator('.sim-events input[type=search]')
    await search.fill('#999999')
    expect(await page.locator('.event-row').count() === 0, 'cargo filter excludes unrelated events')
    await search.fill('#' + fact.cargo)
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export JSON' }).click()])
    const { readFile } = await import('node:fs/promises')
    const exported = JSON.parse(await readFile(await download.path(), 'utf8'))
    expect(exported.events.length > 0 && exported.events.every(e => e.cargo === fact.cargo), 'JSON contains only the filtered cargo')
    const openBreaks = () => page.locator('.event-breaks').click()
    const done = () => page.getByRole('button', { name: 'Done', exact: true }).click()
    await page.locator('.event-row').first().click({ button: 'right' })
    await page.getByRole('button', { name: 'Pause when this happens again' }).click()
    await openBreaks()
    const custom = page.locator('.event-custom')
    expect((await custom.textContent()).includes('Line'), 'repeat breakpoint names the conveyor')
    expect(!(await page.getByRole('checkbox', { name: 'A product falls to the floor' }).isChecked()), 'repeat is scoped to this conveyor')
    await custom.getByRole('checkbox').uncheck()
    expect(await eventsTab.locator('.dock-event-armed').count() === 0, 'disabled rule stays visible but is not armed')
    await custom.getByRole('checkbox').check()
    await done()
    await page.evaluate(() => window.__oip.store.revealPanel('problems'))

    expect(await eventsTab.locator('.dock-event-armed').isVisible(), 'background tab shows an armed breakpoint')
    await eventsTab.click()
    await page.locator('.event-row').first().click({ button: 'right' })
    await page.getByRole('button', { name: /Ignore .*Dropped.* on Line/ }).click()
    await page.locator('.event-row').waitFor({ state: 'detached' })
    expect(await eventsTab.locator('.dock-event-count, .dock-event-armed').count() === 0, 'ignored drop hidden in the dock and repeat disarmed')
    expect(await page.evaluate(() => window.__oip.controller.sim.flowFacts.all().some(f => f.kind === 'dropped')), 'full evidence is retained')
    await page.evaluate(() => window.__oip.store.undo())
    await page.locator('.event-row').first().waitFor()
    await page.evaluate(() => window.__oip.store.redo())
    await page.locator('.event-row').waitFor({ state: 'detached' })
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.controller.sim.flowFacts.all().some(f => f.kind === 'dropped'), null, { timeout: 30000 })
    expect(await page.evaluate(() => !window.__oip.store.getState().paused), 'ignored repeat did not pause the next run')
    await page.evaluate(() => window.__oip.controller.stop())
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    expect(await page.locator('.rec-marker[data-kind=dropped]').count() === 0, 'ignored marker hidden by default')
    const manage = page.getByRole('button', { name: 'Manage ignored events' })
    await manage.click()
    await page.getByRole('checkbox', { name: 'Show ignored events' }).check()
    await done()
    await page.locator('.event-muted').first().waitFor()
    await page.locator('.rec-marker[data-kind=dropped]').first().waitFor()
    expect(await page.evaluate(() => !window.__oip.controller.sim.flowFacts.activeCount), 'showing ignored events never rearms a breakpoint')
    await page.locator('.rec-marker[data-kind=dropped]').first().click()
    await manage.click()
    await page.getByRole('button', { name: 'Remove rule' }).click()
    expect(await page.evaluate(() => !!window.__oip.controller.recording.preview), 'removing an ignore rule keeps the replay view')
    await page.getByRole('button', { name: 'Exit replay' }).click()
    await page.locator('.event-muted').waitFor({ state: 'detached' })
    expect(await eventsTab.locator('.dock-event-armed').isVisible(), 'removing the ignore restores the existing repeat rule')
    await page.evaluate(() => window.__oip.store.revealPanel('problems'))
    console.log('--- run again ---')
    const sizeAtRun = await page.evaluate(() => {
      window.__oip.controller.run()
      return window.__oip.controller.sim.flowFacts.size
    })
    expect(sizeAtRun === 0, `Run empties the log (it held ${sizeAtRun} facts after the call)`)
    await eventsTab.locator('.dock-event-count').waitFor({ state: 'detached' })
    await page.waitForFunction(() => window.__oip.store.getState().paused, null, { timeout: 30000 })
    await page.locator('.event-hit').waitFor()
    await page.locator('.toolbar .rec-strip').waitFor()
    expect(await page.evaluate(() => !window.__oip.controller.recording.preview), 'breakpoint reveals the timeline at the live pause')
    const banner = page.locator('.event-hit')
    expect((await banner.textContent()).includes('Simulation paused') && (await banner.textContent()).includes('Line'), 'banner names the pause and triggering component')
    if (process.argv.includes('--shots')) await page.locator('.sim-events').screenshot({ path: 'e2e/_dbg-event-pause.png' })
    await banner.getByRole('button', { name: 'Review event' }).click()
    expect(await page.evaluate(() => !!window.__oip.controller.recording.preview), 'review opens the recorded event')
    await page.getByRole('button', { name: 'Return to live' }).click()
    // Later boxes can land on earlier ones and lose the conveyor attribution. Catch the next drop anywhere.
    await openBreaks()
    await page.getByRole('checkbox', { name: 'A product falls to the floor' }).check()
    await done()
    const result = await page.evaluate(async () => {
      const c = window.__oip.controller
      const first = c.sim.flowFacts.lastHit
      const at = c.lastFrame.simTime
      const next = await c.stepBy({ until: at + 15 })
      return { first, at, next }
    })
    expect(result.first.kind === 'dropped' && result.first.part === 'belt' && result.at >= result.first.t, 'Play stopped on confirmation of a drop')
    expect(result.next?.breakpoint?.id > result.first.id && result.next.simTime < result.at + 15, 'a multi-step request stops on the next drop')
    await page.evaluate(() => window.__oip.controller.stepBy({ steps: 1 }))
    expect(await banner.count() === 0, 'stepping beyond the hit dismisses its banner')
    await page.evaluate(() => {
      const { controller, store } = window.__oip
      controller.stop()
      store.loadStProgram('VAR Count : DINT; END_VAR Count := Count + 1;')
    })
    await openBreaks()
    await custom.getByRole('button', { name: 'Remove breakpoint' }).click()
    expect(await custom.count() === 0, 'removed the repeat breakpoint')
    await page.evaluate(() => window.__oip.controller.sim.setFlowBreakpoints({
      kinds: [], stallSeconds: 3, variable: 'Count', variableLabel: 'Cycle count changes', setByAgent: ['variable'],
    }))
    expect((await custom.textContent()).includes('Cycle count changes'), 'agent description is visible')
    expect((await custom.textContent()).includes('Set by agent'), 'agent origin is visible')
    await custom.getByRole('checkbox').uncheck()
    expect(await page.evaluate(() => !window.__oip.controller.sim.flowFacts.activeBreakpoints.variable), 'disabled PLC rule is not sampled')
    await custom.getByRole('checkbox').check()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    const change = await page.evaluate(() => window.__oip.controller.sim.flowFacts.lastHit)
    expect(change?.kind === 'variable' && change.before === 0 && change.after > 0, 'breaks on a PLC variable change')
    expect((await banner.textContent()).includes('Cycle count changes'), 'pause identifies the PLC rule')
    await page.evaluate(() => window.__oip.controller.sim.setFlowBreakpoints({ kinds: [], stallSeconds: 3 }))
    await banner.getByRole('button', { name: 'Resume' }).click()
    expect(await banner.count() === 0 && await page.evaluate(() => !window.__oip.store.getState().paused && !!window.__oip.controller.sim.flowFacts.lastHit), 'resume dismisses the banner and keeps the last hit')
    await page.evaluate((scene) => {
      const { controller, store, getPackage } = window.__oip
      controller.stop()
      store.loadStProgram('')
      scene.parts.push({ id: 'sink', name: 'Outfeed', type: 'part', packageId: 'oip.despawner', position: [1.5, 0.45, 0], rotationY: 0, params: {} })
      store.loadScene({ ...scene, packages: scene.parts.map(p => getPackage(p.packageId)) })
    }, SCENE)
    await page.evaluate(() => window.__oip.controller.sim.setFlowBreakpoints({
      kinds: [], stallSeconds: 3, zone: { part: 'sink', link: 'mouth' }, zoneLabel: 'Product reaches the exit',
    }))
    await openBreaks()
    expect((await custom.textContent()).includes('Product reaches the exit'), 'agent arrival rule is visible')
    await custom.getByRole('checkbox').uncheck()
    await custom.getByRole('checkbox').check()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    const entry = await page.evaluate(() => window.__oip.controller.sim.flowFacts.lastHit)
    expect((await banner.textContent()).includes('Outfeed / mouth'), 'zone uses the component display name')
    expect(entry?.kind === 'zone' && entry.part === 'sink' && entry.cargo !== undefined, 'breaks on cargo entry before a sink removes it')
    await page.evaluate(() => window.__oip.controller.stop())
    expect(await banner.count() === 0, 'stop dismisses the banner')

    await page.evaluate(scene => {
      const { controller, store, getPackage } = window.__oip
      const parts = [scene.parts[0], { id: 'case_part', type: 'part', packageId: 'oip.box', name: 'Case 2',
        position: [-1.5, 1.0, 0], rotationY: 0, params: { length: 0.4, width: 0.3, height: 0.3 } }]
      store.loadScene({ ...scene, parts, packages: parts.map(p => getPackage(p.packageId)) })
      controller.sim.setFlowBreakpoints({ kinds: ['dropped'], stallSeconds: 3 })
      controller.run()
    }, SCENE)
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    const named = await page.evaluate(() => window.__oip.controller.sim.flowFacts.lastHit)
    expect(named.cargoName === 'Case 2' && named.message.startsWith('Case 2 fell'), 'named cargo appears in the event message')
    await page.evaluate(() => window.__oip.controller.stop())
    await search.fill('Case 2')
    const row = page.locator('.event-row').first()
    expect((await row.locator('span').nth(1).textContent()).includes('Case 2'), 'product name remains searchable after Stop')
    await search.fill('#' + named.cargo)
    expect(await row.isVisible(), 'numeric cargo search still works')
  } finally {
    await browser.close()
    vite.kill()
  }
  if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`)
    console.error('FAIL verify-flow-facts')
    process.exit(1)
  }
  console.log('\nPASS verify-flow-facts')
}

main().catch((e) => {
  console.error(e)
  console.error('FAIL verify-flow-facts')
  process.exit(1)
})
