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
    // A dev-server reload between runs clears the session breakpoints under test.
    await page.routeWebSocket(url => url.hostname === 'localhost' && url.port === String(PORT) && url.searchParams.has('token'), () => {})
    page.on('pageerror', (e) => {
      failures++
      console.error('  FAIL: page error:', e.message)
    })
    await page.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('check-breakpoints')) localStorage.clear()
        localStorage.setItem('oip-web/tutorial-done', '1')
      } catch {
        /* private-mode storage: harmless here */
      }
    })
    await page.goto(`http://localhost:${PORT}/app/?hook`)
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
    const category = page.locator('.break-builder').getByLabel('Category', { exact: true })
    const saveBreakpoint = () => page.locator('.event-settings .event-done').click()
    expect(await page.locator('.event-settings input[type=checkbox]').count() === 0, 'empty panel has no preset checklist')
    await page.locator('.break-add').click()
    await category.selectOption('product')
    await page.getByLabel('Trigger when', { exact: true }).selectOption('stalled')
    const action = page.getByLabel('On trigger', { exact: true })
    expect(await action.inputValue() === 'pause', 'new breakpoints pause by default')
    await page.getByLabel('Stall duration in seconds').fill('5')
    await saveBreakpoint()
    expect(await page.evaluate(() => window.__oip.controller.sim.flowFacts.breakpoints.stallSeconds === 5), 'empty state opens configurable stall breakpoints')
    await page.locator('.event-settings').getByText('Clear all').click()
    await page.locator('.event-settings').getByText('Clear all breakpoints?').click()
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
    expect(await search.getAttribute('placeholder') === 'Search events…', 'search includes all event types')
    await search.fill('#999999')
    expect(await page.locator('.event-row').count() === 0, 'cargo filter excludes unrelated events')
    await search.fill('#' + fact.cargo)
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export JSON' }).click()])
    const { readFile } = await import('node:fs/promises')
    const exported = JSON.parse(await readFile(await download.path(), 'utf8'))
    expect(exported.events.length > 0 && exported.events.every(e => e.cargo === fact.cargo), 'JSON contains only the filtered cargo')
    const openBreaks = () => page.locator('.event-breaks').click()
    const done = () => page.getByRole('button', { name: 'Done', exact: true }).click()
    await page.locator('.event-row').filter({ has: page.locator('[data-kind=dropped]') }).first().click({ button: 'right' })
    await page.getByRole('button', { name: 'Pause when this happens again' }).click()
    await openBreaks()
    const custom = page.locator('.event-custom')
    expect((await custom.textContent()).includes('Line'), 'repeat breakpoint names the conveyor')
    expect(await custom.count() === 1 && !(await custom.textContent()).includes('Anywhere'), 'repeat is scoped to this conveyor')
    await custom.getByRole('checkbox').uncheck()
    expect(await eventsTab.locator('.dock-event-armed').count() === 0, 'disabled rule stays visible but is not armed')
    await custom.getByRole('checkbox').check()
    await done()
    await page.evaluate(() => window.__oip.store.revealPanel('problems'))

    expect(await eventsTab.locator('.dock-event-armed').isVisible(), 'background tab shows an armed breakpoint')
    await eventsTab.click()
    await page.locator('.event-row').filter({ has: page.locator('[data-kind=dropped]') }).first().click({ button: 'right' })
    await page.getByRole('button', { name: /Ignore .*Dropped.* on Line/ }).click()
    const drops = page.locator('.event-row [data-kind=dropped]')
    await drops.first().waitFor({ state: 'detached' })
    expect(await eventsTab.locator('.dock-event-armed').count() === 0, 'ignored repeat is disarmed')
    // A case can tip during the fall. Its separate event must survive an ignore scoped to drops.
    const tips = await page.evaluate(() => window.__oip.controller.sim.flowFacts.all().filter(f => f.kind === 'tipped').length)
    if (tips) {
      const tipped = page.locator('.event-row').filter({ has: page.locator('[data-kind=tipped]') })
      expect(await tipped.count() === tips, 'the independent tip remains visible')
      expect(Number(await eventsTab.locator('.dock-event-count').textContent()) === tips, 'dock excludes the ignored drops')
      await tipped.first().click({ button: 'right' })
      await page.getByRole('button', { name: /Ignore .*Tipped.* on Infeed/ }).click()
    }
    await page.locator('.event-row').first().waitFor({ state: 'detached' })
    expect(await eventsTab.locator('.dock-event-count, .dock-event-armed').count() === 0, 'fully ignored events clear the dock badges')
    expect(await page.getByText('No simulation events yet', { exact: true }).isVisible(), 'ignored events use the ordinary empty state')
    if (tips) await page.evaluate(() => window.__oip.store.undo())
    const manage = page.getByRole('button', { name: 'Ignore rules (1)' })
    expect(await manage.isVisible(), 'the ignore button counts rules')
    expect(await page.evaluate(() => window.__oip.controller.sim.flowFacts.all().some(f => f.kind === 'dropped')), 'full evidence is retained')
    await page.evaluate(() => window.__oip.store.undo())
    await drops.first().waitFor()
    await page.evaluate(() => window.__oip.store.redo())
    await drops.first().waitFor({ state: 'detached' })
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.controller.sim.flowFacts.all().some(f => f.kind === 'dropped'), null, { timeout: 30000 })
    expect(await page.evaluate(() => !window.__oip.store.getState().paused), 'ignored repeat did not pause the next run')
    await page.evaluate(() => window.__oip.controller.stop())
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    expect(await page.locator('.rec-marker[data-kind=dropped]').count() === 0, 'ignored marker hidden by default')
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
    await page.getByRole('button', { name: 'Close timeline' }).click()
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
    const eventFilter = page.locator('.event-tools select')
    await eventFilter.selectOption('breakpoint')
    expect(await page.locator('.event-row').count() === 1 && await page.locator('.event-row [data-kind=dropped]').isVisible(),
      'a drop that triggers a breakpoint appears only once')
    await eventFilter.selectOption('')
    expect((await banner.textContent()).includes('Simulation paused') && (await banner.textContent()).includes('Line'), 'banner names the pause and triggering component')
    if (process.argv.includes('--shots')) await page.locator('.sim-events').screenshot({ path: 'e2e/_dbg-event-pause.png' })
    const current = page.locator('.event-entry[aria-current="true"]')
    expect(await current.locator('[data-kind=dropped]').isVisible(), 'the triggering drop is highlighted')
    await banner.getByRole('button', { name: 'Replay from here' }).click()
    expect(await page.evaluate(() => !!window.__oip.controller.recording.preview), 'review opens the recorded event')
    await page.getByRole('button', { name: 'Return to live' }).click()
    // Later boxes can land on earlier ones and lose the conveyor attribution. Catch the next drop anywhere.
    await openBreaks()
    await page.locator('.break-add').click()
    await category.selectOption('product')
    expect(await page.getByLabel('Trigger when', { exact: true }).inputValue() === 'dropped', 'product category offers floor drops first')
    await saveBreakpoint()
    expect(await custom.filter({ hasText: 'Any product' }).filter({ hasText: 'Anywhere' }).count() === 1, 'floor drops default to every product and location')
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
      store.loadStProgram('VAR_INPUT CaseMuteA1 : BOOL; END_VAR VAR_OUTPUT CaseFeed : BOOL; END_VAR VAR Count : DINT; END_VAR Count := Count + 1; CaseFeed := CaseMuteA1;')
    })
    await openBreaks()
    await custom.filter({ hasText: 'Line' }).getByRole('button', { name: 'Remove breakpoint' }).click()
    expect(await custom.count() === 1, 'removed only the repeat breakpoint')
    await page.locator('.break-add').click()
    const watchKey = page.getByLabel('Exact PLC watch key')
    // The flyout's ResizeObserver repositions the taller form after Add.
    // Measure the footer once the field is stable, before opening the list.
    await watchKey.click({ trial: true })
    const beforePicker = await page.locator('.event-settings footer').boundingBox()
    await watchKey.click()
    const suggestions = page.locator('.break-list [role=option]')
    await suggestions.first().waitFor()
    expect((await page.locator('.event-settings footer').boundingBox()).y === beforePicker.y, 'opening suggestions leaves form controls in place')
    expect((await suggestions.allTextContents()).some(text => text.includes('Count')), 'stopped picker includes internal variables')
    await watchKey.fill('Case')
    const cases = await suggestions.allTextContents()
    expect(cases.some(v => v.includes('CaseMuteA1')) && cases.some(v => v.includes('CaseFeed')), 'stopped picker finds PLC inputs and outputs')
    await watchKey.fill('CaseMute')
    await watchKey.press('Enter')
    expect(await watchKey.inputValue() === 'CaseMuteA1', 'keyboard selection completes the watch key')
    await page.getByLabel('Trigger when', { exact: true }).selectOption('high')
    expect(await page.getByLabel('Hold for (seconds)').inputValue() === '1'
      && await page.getByLabel('Value', { exact: true }).inputValue() === 'TRUE', 'Boolean hold preset selects TRUE')
    await page.getByLabel('Trigger when', { exact: true }).selectOption('change')
    await watchKey.fill('UnknownKey')
    await watchKey.press('Escape')
    expect(await page.locator('.event-settings .event-done').isDisabled() && await page.locator('.break-builder [role=alert]').isVisible(), 'unknown key blocks saving')
    await page.getByLabel('Trigger when', { exact: true }).selectOption('compare')
    await watchKey.fill('Count')
    await watchKey.press('Enter')
    expect(await page.locator('.break-builder option[value="rise"]').count() === 0, 'numeric keys have no boolean edges')
    await page.getByLabel('Operator', { exact: true }).selectOption('range')
    await page.getByLabel('Value', { exact: true }).fill('3')
    await page.getByLabel('Upper bound').fill('2')
    expect(await page.locator('.event-settings .event-done').isDisabled(), 'reversed numeric range is rejected')
    await page.getByLabel('Upper bound').fill('5')
    expect(await page.locator('.event-settings .event-done').isEnabled(), 'valid numeric range can be saved')
    await page.getByLabel('Operator', { exact: true }).selectOption('>=')
    await page.locator('.break-row input').last().fill('3')
    await page.getByLabel('Hold for (seconds)').fill('0.1')
    await page.getByLabel('Name (optional)', { exact: true }).fill('Third cycle')
    await page.getByLabel('Trigger only once').check()
    await page.locator('.event-settings .event-done').click()
    const comparison = custom.filter({ hasText: 'Count' })
    await comparison.getByRole('button', { name: 'Edit breakpoint' }).click()
    expect(await watchKey.inputValue() === 'Count' && await page.getByLabel('Hold for (seconds)').inputValue() === '0.1', 'edit restores comparison fields')
    await page.locator('.event-settings .event-done').click()
    await page.getByRole('button', { name: 'Disable all', exact: true }).click()
    expect(await page.evaluate(() => !window.__oip.controller.sim.flowFacts.activeCount), 'disable all suspends all sampling')
    await page.getByRole('button', { name: 'Restore enabled' }).click()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    const held = await page.evaluate(() => {
      const log = window.__oip.controller.sim.flowFacts
      return {
        duration: log.pause.time - log.lastHit.t,
        disabled: log.breakpoints.conditions.find(r => r.id === log.lastHit.rule.id)?.disabled,
        active: log.activeBreakpoints,
      }
    })
    expect(held.duration >= 0.09999, 'comparison holds for simulated time')
    expect(held.disabled && !held.active.conditions.length && held.active.repeats.some(r => r.kind === 'dropped'), 'one-shot disarms and leaves the drop breakpoint armed')
    expect((await banner.textContent()).includes('Third cycle'), 'pause names the comparison')
    await eventFilter.selectOption('breakpoint')
    await search.fill('Third cycle')
    expect(await page.locator('.event-row [data-kind=breakpoint]').isVisible() && await page.locator('.event-total').textContent() === '1 event',
      'the named PLC hit is searchable and counted alongside the pause banner')
    expect(await current.locator('div.event-row').isVisible(), 'an unbound condition is highlighted without a focus button')
    await search.fill('')
    await eventFilter.selectOption('')
    expect((await banner.locator('code').textContent()).includes('Count = '), 'pause reports actual values')
    await page.locator('.rec-breakpoint').first().waitFor()
    expect(await page.locator('.rec-breakpoint').count() > 0, 'timeline marks the pause')
    await banner.getByRole('button', { name: 'Rewind 2 s' }).click()
    expect(await page.evaluate(() => !!window.__oip.controller.recording.preview), 'rewind opens recorded history')
    await page.getByRole('button', { name: 'Return to live' }).click()
    await openBreaks()
    expect(await comparison.locator('.break-count').textContent() === '1 hit', 'hit counter updates even after one-shot disarms')
    await comparison.getByRole('button', { name: 'Edit breakpoint' }).click()
    await page.getByLabel('Name (optional)', { exact: true }).fill('Renamed')
    await page.locator('.event-settings .event-done').click()
    expect(await comparison.locator('.break-count').textContent() === '1 hit', 'renaming keeps hit count')
    await page.locator('.break-add').click()
    await watchKey.fill('Count')
    const value = page.locator('.break-list [role=option] code').first()
    await value.waitFor()
    expect(Number(await value.textContent()) >= 3, 'live picker shows the paused value')
    await watchKey.press('Escape')
    await page.locator('.event-settings').getByText('Cancel', { exact: true }).click()
    await done()
    await page.evaluate(() => window.__oip.controller.stop())
    await openBreaks()
    await comparison.getByRole('button', { name: 'Edit breakpoint' }).click()
    await action.selectOption('log')
    await saveBreakpoint()
    await comparison.getByRole('checkbox').check()
    // Keep a later floor drop from pausing while the test opens the timeline.
    await custom.filter({ hasText: 'Any product' }).getByRole('checkbox').uncheck()
    expect(await comparison.getByRole('img', { name: 'Log only' }).isVisible(), 'log-only mode is visible in the list')
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 0.4 && window.__oip.controller.sim.flowFacts.markers.length)
    expect(await page.evaluate(() => {
      const log = window.__oip.controller.sim.flowFacts
      const rule = log.breakpoints.conditions[0]
      return !window.__oip.store.getState().paused && !log.pause && log.hitCount(rule.id) === 1 &&
        rule.disabled && log.markers[0].logOnly && log.markers[0].hit.values.length
    }), 'one-shot PLC logpoint captures values, disarms and keeps running')
    expect(await page.locator('.event-row').filter({ hasText: 'Renamed' }).filter({ hasText: 'Logpoint hit' }).isVisible(), 'logpoint appears in Events')
    if (!await page.locator('.toolbar .rec-strip').isVisible()) {
      await page.locator('.rec-settings').click()
      await page.locator('.rec-details > button.rec-actions').click()
    }
    await page.locator('.rec-breakpoint[data-log=true]').first().waitFor()
    expect(await banner.count() === 0, 'timeline marks logpoints without a pause banner')
    await page.evaluate(() => window.__oip.controller.stop())
    await openBreaks()
    await page.evaluate(() => window.__oip.controller.sim.setFlowBreakpoints({
      kinds: [], stallSeconds: 3, setByAgent: ['change:Count'],
      conditions: [{ id: 'change:Count', name: 'Cycle count changes', hold: 0, test: { type: 'change', key: 'Count' } }],
    }))
    expect((await custom.textContent()).includes('Cycle count changes'), 'agent description is visible')
    expect((await custom.textContent()).includes('Set by agent'), 'agent origin is visible')
    await custom.getByRole('checkbox').uncheck()
    expect(await page.evaluate(() => !window.__oip.controller.sim.flowFacts.activeBreakpoints.conditions.length), 'disabled PLC rule is not sampled')
    await custom.getByRole('checkbox').check()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    const change = await page.evaluate(() => window.__oip.controller.sim.flowFacts.lastHit)
    expect(change?.kind === 'condition' && change.rule.test.key === 'Count' && change.before === 0 && change.after > 0, 'breaks on a PLC variable change')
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
      kinds: [], stallSeconds: 3, zones: [{ part: 'sink', link: 'mouth', name: 'Product reaches the exit' }],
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
    await page.evaluate(() => window.__oip.store.selectMany([]))
    await current.locator('button.event-row').click()
    expect(await page.evaluate(() => window.__oip.store.getState().selectedIds.includes('sink')), 'zone row selects its component')
    await page.evaluate(() => window.__oip.controller.stop())
    expect(await banner.count() === 0, 'stop dismisses the banner')
    expect(await current.count() === 0, 'stop clears the highlighted row')
    await page.locator('[data-row-id="sink"]').first().click({ button: 'right' })
    await page.locator('.context-item').filter({ hasText: 'Add breakpoint' }).click()
    const builder = page.locator('.break-builder')
    await builder.waitFor()
    expect(await builder.getByLabel('Location', { exact: true }).inputValue() === 'sink', 'scene tree targets the chosen component')
    await category.selectOption('zone')
    expect(await page.locator('.event-settings .event-done').isDisabled(), 'duplicate arrival is refused')
    await builder.getByLabel('Transition').selectOption('1')
    await page.locator('.event-settings .event-done').click()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    expect(await page.evaluate(() => window.__oip.controller.sim.flowFacts.activeCount === 2), 'entry and exit rules coexist')
    await banner.getByRole('button', { name: 'Focus component' }).click()
    await banner.getByRole('button', { name: 'Resume' }).click()
    await page.waitForFunction(() => window.__oip.controller.sim.flowFacts.lastHit?.exit)
    const exit = await page.evaluate(() => window.__oip.controller.sim.flowFacts.lastHit)
    expect(exit?.kind === 'zone' && exit.exit && exit.part === 'sink', 'zone exit pauses after removal')
    await page.evaluate(() => window.__oip.controller.stop())
    await openBreaks()
    await custom.filter({ hasText: 'Product reaches the exit' }).getByRole('button', { name: 'Edit breakpoint' }).click()
    await action.selectOption('log')
    await saveBreakpoint()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    expect(await page.evaluate(() => {
      const log = window.__oip.controller.sim.flowFacts
      return log.markers[0].logOnly && log.markers[0].hit.kind === 'zone' && log.pause?.hit.exit
    }), 'logged zone entry continues to the exit breakpoint')
    await page.evaluate(() => window.__oip.controller.stop())

    await page.evaluate(scene => {
      const { controller, store, getPackage } = window.__oip
      const parts = [scene.parts[0], { id: 'case_part', type: 'part', packageId: 'oip.box', name: 'Case 2',
        position: [-1.5, 1.0, 0], rotationY: 0, params: { length: 0.4, width: 0.3, height: 0.3 } }]
      store.loadScene({ ...scene, parts, packages: parts.map(p => getPackage(p.packageId)) })
      controller.sim.setFlowBreakpoints({ kinds: [], stallSeconds: 3 })
    }, SCENE)
    await openBreaks()
    await page.locator('.break-add').click()
    await category.selectOption('product')
    await builder.getByLabel('Product', { exact: true }).selectOption('oip.box')
    await builder.getByLabel('Location', { exact: true }).selectOption('belt')
    await builder.getByLabel('Trigger only once').check()
    await saveBreakpoint()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    const named = await page.evaluate(() => window.__oip.controller.sim.flowFacts.lastHit)
    expect(named.product === 'oip.box' && named.part === 'belt' && await page.evaluate(() => !window.__oip.controller.sim.flowFacts.activeCount),
      'filtered floor drop pauses once and disarms')
    expect(named.cargoName === 'Case 2' && named.message.startsWith('Case 2 fell'), 'named cargo appears in the event message')
    await page.evaluate(() => window.__oip.controller.stop())
    await openBreaks()
    await custom.getByRole('button', { name: 'Edit breakpoint' }).click()
    await action.selectOption('log')
    await saveBreakpoint()
    await custom.getByRole('checkbox').check()
    await done()
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.controller.sim.flowFacts.lastHit?.kind === 'dropped')
    expect(await page.evaluate(() => {
      const log = window.__oip.controller.sim.flowFacts
      return !window.__oip.store.getState().paused && !log.activeCount && log.markers[0].logOnly
    }), 'a one-shot floor logpoint disarms without pausing')
    await page.evaluate(() => window.__oip.controller.stop())
    await search.fill('Case 2')
    const row = page.locator('.event-row').first()
    expect((await row.locator('span').nth(1).textContent()).includes('Case 2'), 'product name remains searchable after Stop')
    await search.fill('#' + named.cargo)
    expect(await row.isVisible(), 'numeric cargo search still works')
    await page.evaluate(scene => {
      const { store, controller, getPackage } = window.__oip
      controller.sim.setFlowBreakpoints({ kinds: [], stallSeconds: 3 })
      const belt = scene.parts[0]
      belt.params.runTag = 'CaseFeed'
      store.loadScene({ ...scene, parts: [belt], packages: [getPackage(belt.packageId)] })
      store.loadStProgram('VAR_OUTPUT CaseFeed : BOOL; END_VAR VAR Count : DINT; END_VAR Count := Count + 1; CaseFeed := Count > 5;')
      store.select('belt')
    }, SCENE)
    await page.locator('[data-param="runTag"] [data-testid="tag-field"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Pause when TRUE' }).click()
    await custom.waitFor()
    expect((await custom.textContent()).includes('CaseFeed becomes true'), 'Inspector adds an edge breakpoint on the bound tag')
    await page.locator('.break-add').click()
    await watchKey.fill('Case')
    await suggestions.first().waitFor()
    expect((await suggestions.first().textContent()).includes('Line'), 'picker identifies the component wired to the tag')
    await suggestions.first().click()
    expect(await watchKey.inputValue() === 'CaseFeed', 'clicking a floating suggestion selects it')
    await page.locator('.event-settings').getByText('Cancel', { exact: true }).click()
    await done()
    expect(await page.locator('[data-row-id="belt"] .part-break-dot').count() === 1, 'tree marks the wired component')
    expect(await page.locator('.inspector .part-break-dot').count() === 1, 'Inspector marks the wired component')
    await search.fill('')
    await page.evaluate(() => window.__oip.controller.run())
    await page.waitForFunction(() => window.__oip.store.getState().paused)
    await search.fill('Line')
    expect((await current.textContent()).includes('CaseFeed'), 'component name finds the associated PLC hit')
    await search.fill('')
    await page.evaluate(() => window.__oip.store.selectMany([]))
    await current.locator('button.event-row').click()
    expect(await page.evaluate(() => window.__oip.store.getState().selectedIds.includes('belt')), 'PLC row selects the wired conveyor')
    await page.evaluate(() => window.__oip.controller.stop())
    await page.evaluate(() => {
      sessionStorage.setItem('check-breakpoints', '1')
      window.__oip.store.loadStProgram('VAR_OUTPUT Renamed : BOOL; END_VAR Renamed := TRUE;')
    })
    await openBreaks()
    await page.locator('.break-issue').waitFor()
    expect((await custom.textContent()).includes('CaseFeed'), 'missing key remains visible for repair')
    await page.reload()
    await page.waitForFunction(() => !!window.__oip?.controller, null, { timeout: 60000 })
    await page.evaluate(() => window.__oip.store.revealPanel('events'))
    await openBreaks()
    await custom.waitFor({ timeout: 5000 })
    expect((await custom.textContent()).includes('CaseFeed'), 'user breakpoint survives reload')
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
