// Verifies the in-app project-test run (src/editor/project/projectTestsRun.ts + TestResultsOverlay) end to
// end in a real browser:
//   - the command is disabled while the project carries no tests, and reachable once it does
//   - running it loads physics lazily, steps real physics + the ST scan in a worker of its own, and shows
//     a verdict per spec with the individual check details
//   - closing the overlay while a test runs ends its worker
//   - a passing and a failing spec are told apart, and the failing one's passing checks still show
//     as passing (CSS scoping: a blanket rule would turn every mark in a failed row red)
//
// The first project is program-only on purpose: a VAR_OUTPUT name is a global tag key (see
// projectTestRunner's "the program's own output names are the global keys"), so this needs no parts
// and no part baking, which keeps the gate about the run rather than about the catalog.
//
// Run: node e2e/verify-project-tests-ui.mjs
/* global process, console, window, localStorage */
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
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

// the canonical seal-in, with no parts: Start latches Run, Stop breaks it
const ST_PROGRAM = `VAR_INPUT
  Start : BOOL;
  Stop : BOOL;
END_VAR
VAR_OUTPUT
  Run : BOOL;
END_VAR

Run := (Run OR Start) AND NOT Stop;
`

const PROJECT = {
  version: 4,
  name: 'Graded',
  scene: { version: 4, parts: [] },
  stProgram: ST_PROGRAM,
  tests: [
    {
      name: 'seal-in latches and unlatches',
      duration: 2,
      inputs: [
        { at: 0.5, tag: 'Start', value: true },
        { at: 0.6, tag: 'Start', value: false },
        { at: 1.5, tag: 'Stop', value: true },
      ],
      checks: [
        { at: 0.2, tag: 'Run', equals: false },
        { eventually: true, within: 1.0, tag: 'Run', equals: true },
        { at: 1.9, tag: 'Run', equals: false },
      ],
    },
    {
      // deliberately wrong: Run is latched at t=1, so asserting false must fail. Its first check is
      // true, which shows a failed row still renders its passing checks as passing.
      name: 'deliberately failing',
      duration: 2,
      inputs: [{ at: 0.5, tag: 'Start', value: true }],
      checks: [
        { at: 0.2, tag: 'Run', equals: false },
        { at: 1.0, tag: 'Run', equals: false },
      ],
    },
  ],
}

async function waitForApp(page) {
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 120000 })
}

async function testsCommand(page) {
  await page.keyboard.press('Control+Shift+P')
  await page.locator('.palette-input').fill('Run Project Tests')
  const row = page.locator('.palette-item').filter({ hasText: 'Run Project Tests' })
  await row.waitFor()
  return row
}

async function startTests(page) {
  const row = await testsCommand(page)
  expect(await row.isEnabled(), 'Run Project Tests is available')
  await page.locator('.palette-item[data-active="true"]').filter({ hasText: 'Run Project Tests' }).waitFor()
  const [worker] = await Promise.all([
    page.waitForEvent('worker', { predicate: w => w.url().includes('projectTests.worker') }),
    page.keyboard.press('Enter'),
  ])
  await page.locator('[data-test-results-overlay]').waitFor()
  return worker
}

async function settled(page) {
  await page.locator('[data-test-run-summary]:is([data-state="pass"], [data-state="fail"])').waitFor({ timeout: 60000 })
  const errors = await page.locator('[data-test-results-overlay] .test-run-error').allTextContents()
  if (errors.length) throw Error(errors.join('\n'))
}

async function closeTests(page) {
  await page.keyboard.press('Escape')
  await page.locator('[data-test-results-overlay]').waitFor({ state: 'detached' })
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'],
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    page.on('pageerror', (e) => {
      failures++
      console.error('  FAIL: page error:', e.message)
    })
    await page.addInitScript(() => {
      try {
        localStorage.setItem('oip-web/tutorial-done', '1')
      } catch {
        /* private-mode storage - the tour just shows up, harmless here */
      }
    })
    await page.goto(`http://localhost:${PORT}/app/?hook`, { timeout: 180000 })
    await waitForApp(page)

    console.log('--- enablement ---')
    const before = await testsCommand(page)
    expect(await before.isDisabled(), 'the command is greyed out before any test exists')
    await page.keyboard.press('Escape')
    await page.locator('.palette-input').waitFor({ state: 'detached' })
    expect(
      await page.evaluate(() => window.__oip.store.getState().testCount === 0),
      'testCount starts at 0',
    )

    console.log('--- load a graded project ---')
    await page.evaluate((project) => window.__oip.store.loadProject(project), PROJECT)
    await waitForApp(page)
    expect(
      await page.evaluate(() => window.__oip.store.getState().testCount === 2),
      'loadProject publishes the test count',
    )
    console.log('--- run them ---')
    await startTests(page)
    await settled(page)

    const verdicts = await page.evaluate(() =>
      [...document.querySelectorAll('[data-test-results-overlay] .test-run-row')].map((row) => ({
        name: row.querySelector('.test-run-name')?.textContent?.replace(/^[✓✗]/, '').trim(),
        ok: row.getAttribute('data-ok'),
        checks: [...row.querySelectorAll('.test-run-check')].map((c) => c.getAttribute('data-ok')),
        error: row.querySelector('.test-run-error')?.textContent ?? null,
      })),
    )
    console.log(JSON.stringify(verdicts, null, 2))

    expect(verdicts.length === 2, 'the overlay shows both verdicts')
    expect(verdicts[0]?.error === null, 'the first spec ran (no thrown error)')
    expect(verdicts[0]?.name === 'seal-in latches and unlatches', 'the first row is named from the spec')
    expect(verdicts[0]?.ok === 'true', 'the correct spec PASSES - real ST scan + physics, in the app')
    expect(
      verdicts[0]?.checks.length === 3 && verdicts[0].checks.every((c) => c === 'true'),
      'all three of its checks are shown, and pass',
    )

    expect(verdicts[1]?.name === 'deliberately failing' && verdicts[1]?.ok === 'false', 'the deliberately-wrong spec FAILS')
    expect(
      verdicts[1]?.checks[0] === 'true' && verdicts[1]?.checks[1] === 'false',
      'inside the failed row, the passing check still reads as passing',
    )

    const mismatch = await page.locator('.test-run-check[data-ok="false"]').innerText()
    expect(mismatch.includes('Run was true at t=1s, expected = false'), 'the failed check shows the observed value and time')

    const summary = await page.textContent('[data-test-run-summary]')
    expect(/1 of 2 tests failed/.test(summary ?? ''), `the summary counts the failure (got: ${summary})`)
    const state = await page.getAttribute('[data-test-run-summary]', 'data-state')
    expect(state === 'fail', 'the summary is marked as a failure for styling')

    // deliberately a raw screenshot, not cleanShot: this captures the UI chrome
    if (process.env.OIP_SHOT) await page.screenshot({ path: process.env.OIP_SHOT })

    expect(await page.locator('[data-test-physics]').count() === 0, 'running tests requires no solver choice')
    await closeTests(page)

    const root = join(import.meta.dirname, '..')
    const jam = JSON.parse(execFileSync(process.execPath, [join(root, 'scripts/lib/readProject.mjs'), join(root, 'examples/projects/jam-detect')],
      { cwd: root, encoding: 'utf8', maxBuffer: 16 << 20 }))
    await page.evaluate(project => window.__oip.store.loadProject(project), jam)
    await waitForApp(page)
    await startTests(page)
    await settled(page)
    const passing = await page.locator('.test-run-row[data-ok="true"]').evaluateAll(rows =>
      rows.map(row => row.querySelectorAll('.test-run-check[data-ok="true"]').length))
    expect(passing.length === 2 && passing[0] === 4 && passing[1] === 9, 'all 13 saved Jam Detection checks pass')
    expect(await page.getAttribute('[data-test-run-summary]', 'data-state') === 'pass', 'the saved line tests pass')
    await closeTests(page)

    await page.evaluate(() => {
      const { controller } = window.__oip
      controller.recording.enable(true)
      controller.run()
    })
    // Play can return while its program is still loading.
    await page.waitForFunction(() => {
      const c = window.__oip.controller
      return c.lastFrame?.simTime > 0 && c.plcWatch?.Start === false
    }, null, { timeout: 60000 })
    await page.evaluate(() => {
      const { controller } = window.__oip
      const error = controller.writePlcValue('Start', 'TRUE')
      if (error) throw Error(error)
    })
    // The guided solver sleeps while the line is empty and stationary.
    // Once the first box moves, every tick must advance it in Rust.
    const first = await page.waitForFunction(() => {
      const { controller, sim } = window.__oip
      if (!controller.lastFrame?.count || controller.plcWatch?.BeltRun !== true) return
      const { steps, rustSteps } = sim.stepStats
      return { steps, rustSteps, time: controller.lastFrame.simTime }
    }, null, { timeout: 60000 }).then(handle => handle.jsonValue())
    await page.waitForFunction(t => {
      const { controller, assetsBusy } = window.__oip
      return controller.lastFrame?.simTime >= t + 3 && controller.plcWatch?.BeltRun === true && !assetsBusy()
    }, first.time, { timeout: 60000 })
    const live = await page.evaluate(async () => {
      const { sim, controller } = window.__oip
      controller.setPaused(true)
      const log = await sim.readRun()
      const { rustSteps, steps, nativeSceneCompiled, nativePlcScans, runtime } = sim.stepStats
      const variant = sim.physicsInfo?.variant
      const linked = sim.linkedReplay
      const count = controller.lastFrame.count
      controller.stop()
      controller.recording.enable(false)
      return { rustSteps, steps, count, nativeSceneCompiled, nativePlcScans, runtime, variant, linked,
        physics: log?.physics, hz: log?.hz, end: log?.end, checks: log?.checks }
    })
    expect(live.variant === 'rust-wasm' && live.runtime?.kind === 'wasm' && live.linked && live.nativeSceneCompiled,
      'ordinary Play uses the linked Rust world ' + JSON.stringify(live))
    expect(live.nativePlcScans > 0 && live.count >= 2 && live.rustSteps > first.rustSteps &&
      live.rustSteps - first.rustSteps === live.steps - first.steps, 'the Rust solver advances every moving step')
    expect(live.physics === 'industrial', 'Play keeps its physics in the input recording')
    expect(live.checks?.length >= 3 && live.checks.length === Math.floor(live.end / live.hz) &&
      live.checks.every(({ step, plc, world }, i) => step === (i + 1) * live.hz && Number.isInteger(plc) && Number.isInteger(world)),
      'every second has a recorded PLC and world checkpoint')

    console.log('--- closing the overlay stops a run under way ---')
    // Wait for a completed first test to prove the worker has loaded and
    // executed before cancelling its ten-hour second test.
    const LONG = { ...PROJECT, name: 'Long', tests: [
      PROJECT.tests[0], { name: 'long', duration: 36000, checks: [{ at: 35999, tag: 'Run', equals: false }] },
    ] }
    await page.evaluate((project) => window.__oip.store.loadProject(project), LONG)
    await waitForApp(page)
    const worker = await startTests(page)
    await page.locator('.test-run-row[data-ok="true"]').first().waitFor({ timeout: 60000 })
    const running = await page.locator('[data-test-run-summary]').getAttribute('data-state')
    const active = page.workers().filter(w => w.url().includes('projectTests.worker'))
    expect(active.length === 1 && active[0] === worker, 'the long run has one active test worker')
    expect(running === 'running' && await page.locator('.test-run-row').count() === 1, 'the second test is still running')
    await Promise.all([
      once(worker, 'close', { signal: AbortSignal.timeout(15000) }),
      closeTests(page),
    ])
    expect(!page.workers().includes(worker), 'Escape dismissed the overlay and ended that worker during its test')
  } finally {
    await browser.close()
    vite.kill()
  }
  if (failures > 0) {
    console.error(`\n${failures} assertion(s) failed`)
    process.exit(1)
  }
  console.log('\nall project-test UI checks passed')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
