// Run node e2e/probes/plc-feedback.mjs [--prod | --native]. OIP_ROUNDS sets the number of measured pairs.
// OIP_FEEDBACK_DIST selects a saved production build for comparison.
// --blocks measures 200 function blocks. --large also measures 1,000.
// The browser clock runs from the edit event through the first frame with
// the requested underline state. This includes the editor's lint delay.
/* global console, document, localStorage, MessageChannel, performance, process, requestAnimationFrame, self, window */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { begin, end, looksContended } from '../_load.mjs'
import { nativeExe } from '../../scripts/lib/nativePaths.mjs'
import { openNative } from '../_native-window.mjs'
import { spawnedPids } from '../_procs.mjs'
import { showPlcEditor } from '../_plc.mjs'
import { startServer } from '../_server.mjs'

const native = process.argv.includes('--native')
const production = native || process.argv.includes('--prod')
const rounds = Number(process.env.OIP_ROUNDS ?? 20)
assert(Number.isSafeInteger(rounds) && rounds > 0)

// Change the declaration on line one. The reference on line two stays
// untouched, so deleting marked text cannot masquerade as a lint response.
const declaration = (bad, n, blocks) => `${blocks ? 'FUNCTION_BLOCK T0 ' : ''}VAR ${bad ? 'OtherCount' : 'InputCount'} : DINT := ${100 + n}; Total : DINT; END_VAR`
const usage = 'Total := InputCount;'

// Match the 50 lines per station in scripts/bench-plc-compiler.mjs.
// A change to the first station leaves every subsequent body intact.
function stationProgram(count) {
  const blocks = [], names = [], calls = []
  for (let i = 0; i < count; i++) {
    blocks.push(...(i === 0 ? [declaration(false, 0, true), usage] : [`FUNCTION_BLOCK T${i}`, 'VAR_OUTPUT Total : DINT; END_VAR']))
    for (let j = 0; j < 45; j++) blocks.push(`Total := Total + ${100 + i + j};`)
    blocks.push('END_FUNCTION_BLOCK')
    names.push(`s${i} : T${i};`)
    calls.push(`s${i}();`)
  }
  return [...blocks, 'VAR', ...names, 'END_VAR', ...calls].join('\n')
}

function summary(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const q = p => sorted[Math.ceil(p * sorted.length) - 1]
  return { p50: q(0.5), p95: q(0.95), samples }
}

// Take marks outside the timing loop. Saved builds without instrumentation
// can still serve as the edit-to-visible baseline.
async function workerStats(page) {
  const events = await page.evaluate(() => {
    const entries = performance.getEntriesByName('oip:program').map(mark => mark.detail)
    performance.clearMarks('oip:program')
    return entries
  })
  if (!events.length) return null
  const sends = events.filter(e => e.event === 'send')
  const replies = events.filter(e => e.event === 'reply')
  const checks = replies.filter(e => e.kind === 'check' && e.status === 'check' && !e.dropped)
  const quantiles = (records, key) => {
    if (!records.length) return null
    const { p50, p95 } = summary(records.map(e => Math.round(e[key] * 100) / 100))
    return { p50, p95 }
  }
  return {
    backends: [...new Set(replies.map(e => e.backend))],
    starts: sends.filter(e => e.cold).length, restarts: sends.filter(e => e.restart).length,
    failures: events.filter(e => e.event === 'failure' || e.status === 'failed').length,
    resyncs: replies.filter(e => e.status === 'resync').length,
    stale: events.filter(e => e.event === 'stale').length,
    snapshots: sends.filter(e => e.payload === 'snapshot').length,
    edits: sends.filter(e => e.payload === 'edit').length,
    reuses: sends.filter(e => e.payload === 'reuse').length,
    sourceBytes: sends.reduce((n, e) => n + e.sourceBytes, 0),
    fullSourceBytes: sends.reduce((n, e) => n + (e.payload === 'reuse' ? 0 : e.documentBytes), 0),
    queueMs: quantiles(sends, 'queueMs'), prepareMs: quantiles(sends, 'prepareMs'),
    checks: checks.length, checkMs: quantiles(checks, 'elapsedMs'), roundTripMs: quantiles(checks, 'roundTripMs'),
  }
}

async function edit(page, code, bad, n, blocks) {
  const line = declaration(bad, n, blocks)
  await code.focus()
  await page.keyboard.press('Control+Home')
  await page.keyboard.press('Shift+End')
  await code.evaluate((editor, { line, usage, bad }) => {
    const result = window.__plcFeedback = {}
    const start = event => {
      result.started = event.type
      result.input = event.timeStamp
      result.handler = performance.now()
      editor.removeEventListener('beforeinput', start, true)
      editor.removeEventListener('input', start, true)
      const sample = () => {
        result.firstFrame ??= performance.now()
        const rows = document.querySelectorAll('.cm-content .cm-line')
        const marks = document.querySelectorAll('.cm-content .cm-lintRange-error')
        const marker = marks[0]
        const expected = bad
          ? marks.length === 1 && marker.textContent === 'InputCount' && marker.closest('.cm-line') === rows[1]
          : !marks.length
        const target = bad ? marker : rows[1]
        if (expected && rows[0]?.textContent === line && rows[1]?.textContent === usage) {
          const rect = target.getBoundingClientRect()
          const clip = target.closest('.cm-scroller').getBoundingClientRect()
          if (rect.width && rect.height && target.checkVisibility() && rect.left < clip.right && rect.right > clip.left && rect.top < clip.bottom && rect.bottom > clip.top) {
            // As in perf-input-latency.mjs, a task after rAF samples the
            // end of frame work. Display presentation can follow later.
            const ch = new MessageChannel()
            ch.port1.onmessage = () => {
              result.end = performance.now()
              result.ms = Math.round((result.end - event.timeStamp) * 10) / 10
              ch.port1.close()
              ch.port2.close()
            }
            ch.port2.postMessage(0)
            return
          }
        }
        requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    }
    editor.addEventListener('beforeinput', start, true)
    editor.addEventListener('input', start, true)
  }, { line, usage, bad })
  await page.keyboard.insertText(line)
  await page.waitForFunction(() => window.__plcFeedback?.ms != null, null, { timeout: 30000 })
  return page.evaluate(() => {
    const { ms, input, handler, firstFrame, end } = window.__plcFeedback
    const marks = performance.getEntriesByName('oip:program')
    const reply = marks.findLast(m => m.startTime >= input && m.startTime <= end &&
      m.detail.status === 'check' && !m.detail.dropped)
    const send = reply && marks.find(m => m.detail.event === 'send' && m.detail.id === reply.detail.id)
    if (!send) return { ms }
    const round = n => Math.round(n * 10) / 10
    return {
      ms, eventDelay: round(handler - input), firstFrame: round(firstFrame - handler),
      beforeSend: round(send.startTime - input), waiting: round(reply.startTime - send.startTime),
      afterReply: round(end - reply.startTime),
    }
  })
}

async function measure(page, lines, blocks = 0) {
  try {
    const program = blocks ? stationProgram(blocks) : [declaration(false, 0), usage, ...Array(lines - 2).fill('Total := Total + 1;')].join('\n')
    assert.equal(program.split('\n').length, lines)
    if (blocks) assert(program.length > 65536)
    await page.evaluate(program => {
      const store = window.__oip.store
      store.loadScene({ version: store.getState().scene.version, parts: [] })
      store.loadStProgram(program)
    }, program)
    await showPlcEditor(page, { timeout: 90000 })
    const code = page.locator('.cm-content').first()
    await code.focus()
    await page.keyboard.press('Control+Home')
    const initial = declaration(false, 0, blocks)
    await code.getByText(initial, { exact: true }).first().waitFor()
    await code.getByText(usage, { exact: true }).first().waitFor()
    const mark = [], clear = []
    // Warm the editor and worker. Every source is distinct, including fixes.
    await edit(page, code, true, 1, blocks)
    await edit(page, code, false, 1, blocks)
    const warmup = await workerStats(page)
    const profiler = process.argv.includes('--profile') && await page.context().newCDPSession(page)
    if (profiler) {
      await profiler.send('Profiler.enable')
      await profiler.send('Profiler.start')
    }
    const load = begin()
    for (let i = 2; i <= rounds + 1; i++) {
      mark.push(await edit(page, code, true, i, blocks))
      clear.push(await edit(page, code, false, i, blocks))
    }
    const conditions = end(load)
    if (profiler) {
      const { profile } = await profiler.send('Profiler.stop')
      await profiler.detach()
      mkdirSync('e2e/out/plc-feedback', { recursive: true })
      writeFileSync(`e2e/out/plc-feedback/${native ? 'native' : 'browser'}-${lines}.cpuprofile`, JSON.stringify(profile))
    }
    const worker = await workerStats(page)
    await page.waitForFunction(expected => window.__oip.store.getState().stProgram === expected, program.replace(initial, declaration(false, rounds + 1, blocks)))
    if (native) assert.deepEqual(worker?.backends, ['native'])
    else {
      const workers = await Promise.all(page.workers().map(worker => worker.evaluate(() => self.name)))
      assert(workers.includes('program'), 'Expected the program worker to be running')
    }
    const timed = [...mark, ...clear].filter(t => t.beforeSend !== undefined)
    const stages = timed.length ? Object.fromEntries(['eventDelay', 'firstFrame', 'beforeSend', 'waiting', 'afterReply'].map(k => {
      const { p50, p95 } = summary(timed.map(t => t[k]))
      return [k, { p50, p95 }]
    })) : null
    console.log(JSON.stringify({ lines, blocks, native, production, rounds, markMs: summary(mark.map(t => t.ms)),
      clearMs: summary(clear.map(t => t.ms)), stages, warmup, worker, conditions, contended: looksContended(conditions) }))
    if (worker) {
      assert.equal(worker.failures + worker.restarts + worker.resyncs, 0, 'Expected an uninterrupted program worker')
      assert(worker.edits > 0 && worker.sourceBytes < worker.fullSourceBytes, 'Expected incremental source updates')
      assert(worker.checks >= rounds * 2, 'Expected one completed check per measured edit')
    }
  } catch (error) {
    const state = await page.evaluate(() => ({
      rows: [...document.querySelectorAll('.cm-content .cm-line')].slice(0, 2).map(el => el.textContent),
      diagnostics: [...document.querySelectorAll('.cm-lintRange-error')].slice(0, 5).map(el => el.textContent),
      timing: window.__plcFeedback,
      source: window.__oip?.store.getState().stProgram.slice(0, 120),
    })).catch(() => null)
    console.error({ lines, state })
    throw error
  }
}

const { url, vite } = await startServer({
  production, isolated: process.argv.includes('--isolated'),
  distDir: native ? join(dirname(nativeExe), 'dist') : process.env.OIP_FEEDBACK_DIST,
})
let browser, child
try {
  let page
  const size = { width: 1440, height: 960 }
  if (native) {
    const dir = resolve('e2e/out/native-feedback')
    mkdirSync(dir, { recursive: true })
    const opened = await openNative({ dir, size, exe: nativeExe })
    browser = opened.browser
    child = opened.child
    page = opened.page
  } else {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage({ viewport: size })
  }
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  if (!native) {
    await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
    await page.goto(url + '?hook', { timeout: 90000 })
  }
  await page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 90000 })
  if (process.argv.includes('--blocks') || process.argv.includes('--large')) {
    await measure(page, 10002, 200)
    if (process.argv.includes('--large')) await measure(page, 50002, 1000)
  } else {
    for (const lines of [8, 1000]) await measure(page, lines)
  }
  assert.deepEqual(errors, [])
} finally {
  await browser?.close()
  if (child && spawnedPids.has(child.pid)) child.kill()
  await vite.kill()
}
