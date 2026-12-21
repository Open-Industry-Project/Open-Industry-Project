// The run log (`?runlog`, src/editor/runLog.ts): what a run did on a device, as text to paste. It is how a phone,
// which has no console to open, reports a run that goes wrong on it alone.
//
// It is off unless the URL asks for it, so nothing else notices when it stops recording. This runs the demo with it
// on and holds what a reader of a log relies on:
//   1. the overlay is there before Play, and the log has the messages that start the run
//   2. the program's input and output changes are in it, in sim time
//   3. the timers are read from the variable table, and one that runs reads a whole number of scans
//   4. cargo that moved is listed
//   5. Stop and copy ends the recording, leaves the run going and gives text that parses
// Repeat on the general worker with dedicated and inline PLC scans.
//
// Run: node e2e/verify-runlog.mjs
/* global process, console, window, localStorage, document */
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

const { port: PORT, vite } = await startServer()

let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

/** Sample the demo at fixed simulation times, then resume at 4x and stop only the recording. */
async function record(browser, query, simSec) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  // An unrelated dev server reload would discard the log mid-run.
  await page.routeWebSocket(url => url.hostname === 'localhost' && url.port === String(PORT) && url.searchParams.has('token'), () => {})
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e).split('\n')[0]))
  try {
    await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* private mode */ } })
    await page.goto(`http://localhost:${PORT}/app/?scene=demo&runlog${query}`)
    await page.waitForFunction(() => !!window.__oip?.controller && window.__oip.assetsBusy?.() === false, null, { timeout: 240000, polling: 250 })
    const shownBeforePlay = await page.waitForSelector('.run-log-overlay', { timeout: 30000 }).then(() => true, () => false)
    // A log timestamps a change on the first frame that shows it. With a busy GPU, two
    // samples of the same edge can otherwise be more than 100 ms apart at 4x.
    await page.evaluate(async duration => {
      const { controller } = window.__oip
      controller.setTimeScale(4)
      controller.run()
      controller.setPaused(true)
      for (let sample = 1; sample <= duration * 20; sample++) {
        const step = await controller.stepBy({ until: sample / 20 })
        if (!step || step.interrupted) throw Error(`Run stopped at sample ${sample}`)
      }
    }, simSec)
    const onTop = await page.evaluate(() => {
      const r = document.querySelector('.run-log-overlay button').getBoundingClientRect()
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.run-log-overlay') !== null
    })
    await page.evaluate(() => {
      window.__oip.controller.setPaused(false)
      document.querySelector('.run-log-overlay button').click()
    })
    await page.waitForSelector('.run-log-overlay textarea', { timeout: 15000 })
    const text = await page.inputValue('.run-log-overlay textarea')
    await page.waitForFunction(t => window.__oip.controller.lastFrame?.simTime > t, simSec, { timeout: 15000 })
    const after = await page.evaluate(() => ({
      running: window.__oip.store.getState().running,
      taps: window.__oip.sim.frameTap === null && window.__oip.sim.postTap === null,
      thread: window.__oip.sim.stepStats?.plcThread === true,
      linked: window.__oip.sim.stepStats?.nativeSceneCompiled === true && window.__oip.sim.stepStats.nativePlcScans > 0,
      buttons: [...document.querySelectorAll('.run-log-overlay button')].map((b) => b.textContent),
    }))
    return { text, shownBeforePlay, onTop, after, errors }
  } finally {
    await page.close()
  }
}

const first = (log, key, value) => log.changes.find((c) => c[1] === key && c[2] === value)?.[0]
const seconds = 30
const casesThroughEnd = log => log.changes.filter(c => c[1] === 'o:Cases').map(c => c[2])

const browser = await chromium.launch({ headless: true })
try {
  const typed = await record(browser, '&plcthread', seconds)
  check('the baseline scans on a dedicated worker', typed.after.thread && !typed.after.linked, JSON.stringify(typed.after))
  let log = null
  try {
    log = JSON.parse(typed.text)
  } catch { /* checked below */ }
  check('the overlay is there before Play, above the app', typed.shownBeforePlay && typed.onTop)
  check('Stop and copy gives text that parses', log !== null && log.version === 1, `${Math.round(typed.text.length / 1024)} KB`)
  if (log) {
    const types = log.messages.map((m) => m[2])
    check('the log has the messages that start the run', ['start', 'runProgram', 'beginStepping'].every((t) => types.includes(t)), [...new Set(types)].join(' '))
    check('...and the speed change the page asked for', types.filter((t) => t === 'setTimeScale').length >= 1)
    check('the program was attached through the run', log.seconds.length >= 30 && log.seconds.every((s) => s.plc === true), `${log.seconds.length} seconds`)
    const cases = log.changes.filter((c) => c[1] === 'o:Cases')
    check('the case count climbs in sim time', cases.length >= 6 && cases.every((c, i) => i === 0 || (c[2] === cases[i - 1][2] + 1 && c[0] > cases[i - 1][0])), cases.map((c) => `${c[2]}@${(c[0] / 1000).toFixed(1)}`).join(' '))
    check('the first row shifts about ten seconds in', Math.abs((first(log, 'o:Shift', true) ?? 0) - 9500) < 400, `Shift at ${first(log, 'o:Shift', true)} ms`)
    const names = [...new Set(log.timers.map((t) => t[1]))]
    check('the timers are read from the variable table', ['Main.RowPacked', 'Main.ShiftPulse', 'Main.BlinkOn'].every((n) => names.includes(n)), names.join(' '))
    // a demo scan is 10 ms, and a timer short of its preset has run a whole number of them: a reading between
    // two is a timer working from a clock that is not the scan's
    const odd = log.timers.filter((t) => typeof t[2] !== 'number' || Math.abs(t[2] / 10 - Math.round(t[2] / 10)) > 1e-9)
    check('every timer reading is a whole number of scans', log.timers.length > 50 && odd.length === 0, `${log.timers.length} readings${odd.length ? `, first odd ${JSON.stringify(odd[0])}` : ''}`)
    const blinks = log.timers.filter((t) => t[1] === 'Main.BlinkOn' && t[3] === true)
    check('the lamp timer keeps firing to the end of the run', blinks.length > 10 && blinks[blinks.length - 1][0] > 25000, `${blinks.length} times, last at ${blinks[blinks.length - 1]?.[0]} ms`)
    check('cargo that moved is listed', log.seconds.filter((s) => s.moved.length > 0 && s.moved.length % 4 === 0).length >= 20)
    check('what the page was is last, where a cut paste keeps it', Object.keys(log).at(-1) === 'about' && typeof log.about.build === 'string' && log.about.page.includes('runlog'), log.about.build)
    check('nothing ran out of room', log.truncated === false)
  }
  check('the recording ends at the press and the run goes on', typed.after.running === true && typed.after.taps, JSON.stringify(typed.after))
  check('Copy is offered', typed.after.buttons.includes('Copy'), typed.after.buttons.join(', '))
  check('no page errors', typed.errors.length === 0, typed.errors.slice(0, 3).join(' | '))

  for (const [label, query, linked] of [['inline PLC', '&plcthread=0', false], ['linked Rust', '&world=wasm', true]]) {
    const sample = await record(browser, query, seconds)
    let other = null
    try {
      other = JSON.parse(sample.text)
    } catch { /* checked below */ }
    check(`${label} uses the requested host`, !sample.after.thread && sample.after.linked === linked, JSON.stringify(sample.after))
    check(`${label} produces a complete run log`, other?.version === 1 && !other.truncated && other.seconds.length >= 30)
    if (log && other) {
      // A frame can miss a one-step pulse. Compare signals that hold their value.
      for (const [key, value] of [['o:Shift', true], ['i:LayerReady', true], ['o:ArmCmd', 1]]) {
        const a = first(log, key, value)
        const b = first(other, key, value)
        check(`${label} agrees on ${key} timing`, Math.abs(a - b) <= 100, `${a}/${b} ms`)
      }
      const a = casesThroughEnd(log)
      const b = casesThroughEnd(other)
      check(`${label} counts the same cases`, a.length === b.length && a.every((n, i) => n === b[i]), `${a} and ${b}`)
    }
    check(`${label} has no page errors`, sample.errors.length === 0, sample.errors.slice(0, 3).join(' | '))
  }
} finally {
  await browser.close()
  vite?.kill()
}
console.log(failures === 0 ? '\nverify-runlog: all checks passed' : `\nverify-runlog: ${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
