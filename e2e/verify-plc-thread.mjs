// The controller on a worker of its own (src/sim/plcThread.ts), in the browser. plcThread.test.ts holds the
// hand-over to what a controller on the sim worker does, with both ends on one thread. Only a browser has the two
// workers: this checks that a program scans over there, that parts and program reach each other across it, that a
// force and a fault cross it, that Stop and a second run leave nothing behind, and that a run after a clean Stop
// restarts the controller it had (sim/worker.ts). The same run with ?plcthread=0
// must come out the same, apart from where it scanned.
// Run: node e2e/verify-plc-thread.mjs [--headed]
/* global process, console, window, localStorage */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const { port: PORT, vite } = await startServer()
const HEADED = process.argv.includes('--headed')

let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

// Go runs the belt, the belt answers on Moving, and Echo follows Moving: one trip from the program to a part and
// back. Count counts scans. Bad is an index the fault check sends out of range.
const PROGRAM = `VAR
  Go : BOOL;
  Moving : BOOL;
  Echo : BOOL;
  Count : DINT;
  Pulse : BOOL;
  Bad : INT;
  Slots : ARRAY[0..3] OF INT;
END_VAR
Go := TRUE;
Echo := Moving;
Count := Count + 1;
Pulse := NOT Pulse;
Slots[Bad] := 1;
`

const stats = (page) => page.evaluate(() => ({ ...(window.__oip.sim.stepStats ?? {}) }))

async function run(browser, query, threaded) {
  const label = threaded ? 'own worker' : 'sim worker'
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  // Keep a dev server reload from discarding the controller between restarts.
  await page.routeWebSocket(url => url.hostname === 'localhost' && url.port === String(PORT) && url.searchParams.has('token'), () => {})
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  try {
    await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* private mode */ } })
    await page.goto(`http://localhost:${PORT}/app/${query}`)
    await page.evaluate(() => localStorage.clear()).catch(() => {})
    await page.reload()
    await page.waitForFunction(() => !!window.__oip?.store && !!window.__oip?.controller, null, { timeout: 120000, polling: 200 })
    await page.evaluate((src) => {
      const st = window.__oip.store
      st.loadScene({
        version: st.getState().scene.version,
        parts: [{ id: 'belt', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 0.8, 0], rotationY: 0, params: { shapePreset: 'custom', segments: [[3, 0]], width: 0.8, standHeight: 0.8, speed: 0.5, runTag: 'Go', runningTag: 'Moving' } }],
      })
      st.loadStProgram(src)
    }, PROGRAM)
    await page.evaluate(() => window.__oip.store.revealPanel('watch'))
    const add = page.getByTestId('plc-watch-add-name')
    await add.fill('Count, Pulse')
    await add.press('Enter')
    await page.getByTestId('plc-watch-row').last().waitFor()
    await page.evaluate(() => window.__oip.controller.run())
    const counting = await page.waitForFunction(() => (window.__oip.controller.plcWatch?.Count ?? 0) > 50, null, { timeout: 90000 }).then(() => true, () => false)
    check(`${label}: the program scans`, counting)
    if (!counting) return
    const s = await stats(page)
    check(`${label}: the scans are made ${threaded ? 'on a worker of their own' : 'on the sim worker'}`, (s.plcThread === true) === threaded, `plcThread ${s.plcThread}`)
    check(`${label}: their cost is reported`, (s.plcSplit?.scans ?? 0) > 50 && s.plcSplit.scanMs > 0, JSON.stringify(s.plcSplit))

    // program -> part -> program
    const echoed = await page.waitForFunction(() => window.__oip.controller.plcWatch?.Echo === true, null, { timeout: 15000 }).then(() => true, () => false)
    check(`${label}: the belt runs on the program's output and the program reads the belt's answer`, echoed)
    check(`${label}: a frame carries the process image`, await page.evaluate(() => window.__oip.sim.plcState?.outputs?.Go === true && window.__oip.sim.plcState?.inputs?.Moving === true), JSON.stringify(await page.evaluate(() => ({ o: window.__oip.sim.plcState?.outputs, i: window.__oip.sim.plcState?.inputs }))))
    check(`${label}: ...and each task's scan time`, await page.evaluate(() => (window.__oip.sim.plcState?.scanTimes?.[0]?.scans ?? 0) > 0))

    // At 100 scans/s a one-scan pulse can disappear between two editor frames.
    const trace = await page.evaluate(() => window.__oip.sim.traceTags(['Count', 'Pulse', 'Absent'], 0.6))
    const counts = trace?.changes?.filter(c => c.tag === 'Count') ?? []
    const pulses = trace?.changes?.filter(c => c.tag === 'Pulse') ?? []
    check(`${label}: one change per scan, including both edges of a pulse`,
      trace?.scans > 3 && trace.missing?.[0] === 'Absent' && counts.length === trace.scans && pulses.length === trace.scans &&
      counts.every((c, i) => c.scan === i + 1 && c.value === trace.initial.Count + i + 1 &&
        Math.abs(c.t - c.value * 0.01) < 1e-6 && c.t >= trace.from && c.t <= trace.to + 1e-6 &&
        pulses[i].scan === c.scan && pulses[i].t === c.t && pulses[i].value === (i % 2 ? trace.initial.Pulse : !trace.initial.Pulse)),
      trace?.error ?? `${counts.length} counts, ${pulses.length} edges in ${trace?.scans} scans`)

    // A saved clip needs a frame. Under load many scans can run between two frames.
    if (threaded) await page.waitForFunction(() => {
      const h = window.__oip.controller.recording.history
      return h.end - h.start > 0.4 && h.scans.info().ranges.at(-1)?.to > h.adjacent(h.start + 0.05, 1) + 0.01
    }, null, { timeout: 60000 })
    const recorded = await page.evaluate(() => {
      const h = window.__oip.controller.recording.history
      return { count: h.scans.read('Count'), pulse: h.scans.read('Pulse'), frame: h.adjacent(h.start + 0.05, 1) }
    })
    const values = recorded.count?.changes ?? []
    const edges = recorded.pulse?.changes ?? []
    check(`${label}: recording keeps every selected scan through a separate live trace`,
      values.length > 40 && values.length === edges.length && values.every(({ t, scan, value }, i) =>
        value === scan && value === recorded.count.valueAtFrom + i + 1 && Math.abs(t - value * 0.01) < 1e-6 &&
        edges[i].scan === scan && edges[i].value === !!(value % 2)), `${values.length} counts and ${edges.length} edges`)
    if (threaded && values.length > 40) {
      const first = Math.min(values.length - 29, Math.max(0, values.findIndex(c => c.t >= recorded.frame) - 14))
      const from = values[first].t, to = values[first + 28].t
      const saving = page.waitForEvent('download')
      await page.evaluate(([a, b]) => window.__oip.controller.recording.save(a, b), [from, to])
      const { stdout } = await promisify(execFile)(process.execPath, ['scripts/read-recording.mjs', await (await saving).path()])
      const [summary, ...rows] = stdout.trim().split('\n').map(line => JSON.parse(line))
      const changes = rows.filter(row => row.tag === 'Count' && row.scan)
      check(`${label}: the CLI reads a scan-accurate clip with the correct baseline`,
        summary.scans?.ranges[0]?.initial.Count === values[first].value && changes.length === 28 &&
        changes.every((row, i) => row.scan === values[first + i + 1].scan && row.value === values[first + i + 1].value))
    }

    // a force holds Go off against the program, so the belt stops and Echo follows it down
    await page.evaluate(() => window.__oip.controller.forcePlcValue('Go', 'FALSE'))
    const stopped = await page.waitForFunction(() => window.__oip.controller.plcWatch?.Go === false && window.__oip.controller.plcWatch?.Echo === false, null, { timeout: 15000 }).then(() => true, () => false)
    check(`${label}: a force holds an output against the program, and the belt follows`, stopped)
    await page.evaluate(() => window.__oip.controller.releasePlcForces?.())
    const again = await page.waitForFunction(() => window.__oip.controller.plcWatch?.Echo === true, null, { timeout: 15000 }).then(() => true, () => false)
    check(`${label}: released, the program has it again`, again)

    // each step is scanned for once, wherever the scans are made: 60 steps a second on a 10 ms scan is 5 scans to 3 steps
    const a = await stats(page)
    await page.waitForTimeout(1500)
    const b = await stats(page)
    const perStep = (b.plcSplit.scans - a.plcSplit.scans) / (b.steps - a.steps)
    check(`${label}: the scans a step gets are the ones its time covers, no more`, b.steps - a.steps > 30 && Math.abs(perStep - 5 / 3) < 0.06, `${perStep.toFixed(3)} scans a step over ${b.steps - a.steps} steps`)

    // a pause shows the values the program stopped at, not the last table sent before it: at 8x that can be 0.8 s of sim
    // time old. Several pauses, since one may fall just after a table. (3 scans: a step's, and those made for the next)
    await page.evaluate(() => window.__oip.controller.setTimeScale(8))
    const behind = []
    for (let k = 0; k < 8; k++) {
      await page.waitForTimeout(400 + 23 * k)
      await page.evaluate(() => window.__oip.controller.setPaused(true))
      await page.waitForTimeout(300)
      behind.push(await page.evaluate(() => window.__oip.controller.lastFrame.simTime - window.__oip.controller.plcWatch.Count * 0.01))
      await page.evaluate(() => window.__oip.controller.setPaused(false))
    }
    await page.evaluate(() => window.__oip.controller.setTimeScale(1))
    check(`${label}: paused at 8x, the values shown are the ones it stopped at`, behind.length === 8 && behind.every((s) => Math.abs(s) <= 0.031), behind.map((s) => s.toFixed(3)).join(' '))

    // a fault stops the program and names the place, and the sim goes on
    await page.evaluate(() => window.__oip.controller.writePlcValue('Bad', '9'))
    const faulted = await page.waitForFunction(() => window.__oip.controller.programStatus?.attached === false, null, { timeout: 15000 }).then(() => true, () => false)
    check(`${label}: an index out of range faults the program`, faulted, JSON.stringify(await page.evaluate(() => window.__oip.controller.programStatus)))
    check(`${label}: ...with a message that says so`, /out of bounds/.test(JSON.stringify(await page.evaluate(() => window.__oip.controller.plcFaults ?? window.__oip.controller.programStatus))))
    const stepsAt = (await stats(page)).steps
    await page.waitForTimeout(500)
    check(`${label}: the physics steps on without it`, (await stats(page)).steps > stepsAt)

    // Stop, and a second run from the top
    const detached = await page.evaluate(() => window.__oip.sim.traceTags(['Count'], 0.1))
    check(`${label}: the detached program cannot be traced`, !!detached?.error)
    await page.evaluate(() => window.__oip.controller.stop())
    await page.waitForFunction(() => window.__oip.store.getState().running === false, null, { timeout: 15000 })
    await page.evaluate(() => window.__oip.controller.run())
    const second = await page.waitForFunction(() => (window.__oip.controller.plcWatch?.Count ?? 0) > 20 && window.__oip.controller.programStatus?.attached === true, null, { timeout: 60000 }).then(() => true, () => false)
    check(`${label}: a second run scans from the start`, second)
    check(`${label}: ...on a controller compiled for it, the last run having ended in a fault`, (await stats(page)).plcKept !== true)

    // Stop with nothing wrong, and a third run: the controller of the second is kept and restarted, not compiled
    await page.waitForFunction(() => (window.__oip.controller.plcWatch?.Count ?? 0) > 300, null, { timeout: 30000 })
    const counted = await page.evaluate(() => window.__oip.controller.plcWatch.Count)
    const partial = await page.evaluate(async () => {
      const pending = window.__oip.sim.traceTags(['Count'], 10)
      const other = await window.__oip.sim.traceTags(['Count'], 0.1)
      window.__oip.controller.stop()
      return { other, trace: await pending }
    })
    check(`${label}: a second request leaves the first trace intact and Stop returns it`,
      !!partial.other?.error && !!partial.trace?.stopped && typeof partial.trace.initial.Count === 'number',
      partial.trace?.error ?? partial.trace?.stopped)
    await page.waitForFunction(() => window.__oip.store.getState().running === false, null, { timeout: 15000 })
    await page.evaluate(() => window.__oip.controller.run())
    const fromZero = await page.waitForFunction((n) => { const c = window.__oip.controller.plcWatch?.Count ?? 0; return c > 0 && c < n && window.__oip.controller.programStatus?.attached === true }, counted, { timeout: 60000 }).then(() => true, () => false)
    check(`${label}: a third run counts from the start again`, fromZero, `the second run had counted ${counted}`)
    const third = await stats(page)
    check(`${label}: ...on the controller the second run had`, third.plcKept === true && (third.plcThread === true) === threaded, `plcKept ${third.plcKept}, plcThread ${third.plcThread}`)
    const echoedAgain = await page.waitForFunction(() => window.__oip.controller.plcWatch?.Echo === true, null, { timeout: 15000 }).then(() => true, () => false)
    check(`${label}: ...which runs the belt and reads its answer`, echoedAgain)
    await page.evaluate(() => window.__oip.controller.forcePlcValue('Go', 'FALSE'))
    const held = await page.waitForFunction(() => window.__oip.controller.plcWatch?.Go === false && window.__oip.controller.plcWatch?.Echo === false, null, { timeout: 15000 }).then(() => true, () => false)
    check(`${label}: ...and takes a force`, held)
    check(`${label}: no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '))
  } finally {
    await page.close()
  }
}

const browser = await chromium.launch({ headless: !HEADED, ...(process.env.OIP_BROWSER_CHANNEL ? { channel: process.env.OIP_BROWSER_CHANNEL } : {}) })
try {
  await run(browser, '?hook&plcthread', true)
  await run(browser, '?hook&plcthread=0', false)
} finally {
  await browser.close()
  vite?.kill()
}
console.log(failures === 0 ? '\nverify-plc-thread: all checks passed' : `\nverify-plc-thread: ${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
