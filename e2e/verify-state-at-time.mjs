// get_state_at_time against the live editor: the demo runs with its program on a worker of its own, a box is frozen
// and a stop button pressed, and the run is paused at a moment. What the editor showed there (every listed program
// value, the frozen box's position) must be what the tool reads from its replay of the recorded inputs, and the
// interventions before it must be listed. The run saved with its replay data must then verify, and give the same value,
// when scripts/replay-recording.mjs replays the file.
//
// Run: node e2e/verify-state-at-time.mjs
/* global window, document, localStorage, console, process, setTimeout, Buffer */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'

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

const { port, vite } = await startServer()
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(fakeAgentBridge)
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?scene=demo&plcthread`)
  await page.waitForFunction(() => window.__agentBridge?.tools && window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 120000 })
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 2, null, { timeout: 60000 })
  const fixture = await page.evaluate(() => {
    const { controller: c, store } = window.__oip
    const parts = store.getState().scene.parts
    const stop = parts.find((p) => p.name === 'Dock E-stop')
    const box = parts.filter((p) => p.packageId === 'oip.box')[1]
    if (!stop || !box) throw Error('Missing demo fixtures')
    c.sim.freezeBody(box.id, true)
    c.sim.usePart(stop.id)
    return { box: box.id, threaded: c.stepStats.plcThread, at: c.lastFrame.simTime }
  })
  assert.ok(fixture.threaded, 'the program runs on a worker of its own')
  await page.waitForFunction((t) => window.__oip.controller.lastFrame.simTime > t + 1.5, fixture.at)

  // the moment: paused, then stepped to a whole step a second on, so the editor shows exactly that step
  const live = await page.evaluate(async (boxId) => {
    const c = window.__oip.controller
    c.setPaused(true)
    await new Promise((r) => setTimeout(r, 200))
    const hz = window.__oip.store.getState().simHz
    const time = Math.round((c.lastFrame.simTime + 1) * hz) / hz
    await c.sim.stepBy({ until: time })
    const f = c.lastFrame
    const i = f.partIds.indexOf(boxId)
    return {
      time: f.simTime,
      cargo: f.ids[i],
      position: Array.from(f.positions.subarray(3 * i, 3 * i + 3)),
      watch: c.plcWatch,
    }
  }, fixture.box)
  console.log('paused at', live.time, 's; frozen box is cargo', live.cargo)

  const call = (name, args) => page.evaluate(([n, a]) => window.__agentCall(n, a), [name, args])
  const got = await call('get_state_at_time', { times: [1, live.time], cargo: [live.cargo] })
  assert.equal(got.ok, true, got.error)
  const { states, divergedBy } = got.value
  assert.equal(divergedBy, undefined, 'the replay matched the recorded run')
  const state = states.find((s) => Math.abs(s.time - live.time) < 1e-9)
  assert.ok(state, `a state at ${live.time}`)
  assert.equal(state.verified, true)

  // every listed program value is what the editor showed at that step
  const listed = Object.entries(state.plc.listed.values)
  assert.ok(listed.length > 20, `listed ${listed.length} program values`)
  const wrong = listed.filter(([k, v]) => live.watch[k] !== undefined && String(live.watch[k]) !== String(v))
  assert.deepEqual(wrong, [], 'program values match the live run')
  const earlier = states.find((s) => s !== state)
  const moved = Object.entries(earlier.plc.listed.values).filter(([k, v]) => String(state.plc.listed.values[k]) !== String(v))
  assert.ok(moved.length > 0, 'the values at 1 s, before the stop was pressed, differ, so the comparison above is not vacuous')

  // the frozen body stands where the editor drew it
  const body = state.cargo.bodies.find((b) => b.id === live.cargo)
  assert.ok(body, 'the frozen box is in the replayed state')
  body.position.forEach((v, k) => assert.ok(Math.abs(v - live.position[k]) < 1e-3, `position ${k}: ${v} vs ${live.position[k]}`))
  assert.ok(Array.isArray(body.touching) && body.velocity.length === 3)

  // the interventions before the moment: the freeze and the button press
  const types = (await call('get_state_at_time', { times: [live.time], include: ['interventions'], window: 30 })).value.states[0].interventions.rows.map((r) => r.type)
  assert.ok(types.includes('freezeBody') && types.includes('usePart'), types.join(', '))

  // tags alone answer from the exact tag history, without a replay
  const tags = await call('get_state_at_time', { times: [live.time], include: ['tags'] })
  assert.equal(tags.ok, true, tags.error)
  assert.ok(Object.keys(tags.value.states[0].tags.commands ?? {}).length + Object.keys(tags.value.states[0].tags.written ?? {}).length > 0)

  // the same run saved with its replay data, then replayed from the file by the command line
  const dir = mkdtempSync(join(tmpdir(), 'oip-state-at-'))
  try {
    const path = join(dir, 'run.oiprec')
    const download = page.waitForEvent('download')
    const saved = await call('export_recording', { replay: true })
    assert.equal(saved.ok, true, saved.error)
    await (await download).saveAs(path)
    const cli = (...extra) => spawnSync(process.execPath, ['scripts/replay-recording.mjs', path, ...extra], { encoding: 'utf8' })
    const verify = cli()
    const verdict = JSON.parse(verify.stdout)
    assert.equal(verify.status, 0, verify.stdout + verify.stderr)
    assert.equal(verdict.verified, true)
    const key = listed.find(([k]) => live.watch[k] !== undefined)[0]
    const read = cli('--at', String(live.time), '--include', 'plc', '--variables', key)
    assert.equal(read.status, 0, read.stdout + read.stderr)
    const value = JSON.parse(read.stdout).states[0].plc.variables[key]
    assert.equal(String(value), String(live.watch[key]), `${key} read from the file`)
    console.log(`file replay verified over ${verdict.checked} checkpoints; ${key} = ${value} at ${live.time} s`)

    // a file from another build whose replay no longer matches: refused, and the build named as the likely reason
    const bytes = readFileSync(path)
    const cut = bytes.indexOf(10)
    const header = JSON.parse(bytes.toString('utf8', 0, cut))
    header.replay.build = 'abc1234'
    header.replay.log.checks[0].world ^= 1
    writeFileSync(path, Buffer.concat([Buffer.from(JSON.stringify(header)), bytes.subarray(cut)]))
    const other = cli()
    const odd = JSON.parse(other.stdout)
    assert.equal(other.status, 1, other.stdout)
    assert.equal(odd.verified, false)
    assert.equal(odd.sameBuild, false)
    assert.match(odd.note ?? '', /another build/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // what was done by hand is on the timeline, and turning recording off marks where exact replay ends
  const marks = await page.evaluate(async () => {
    const c = window.__oip.controller
    c.recording.timeline(true)
    c.recording.enable(false)
    await c.sim.stepBy({ steps: 3 })
    await new Promise((r) => setTimeout(r, 300))
    const labels = [...document.querySelectorAll('.rec-intervention')].map((b) => b.getAttribute('aria-label'))
    return { labels, cut: document.querySelector('.rec-cut-label')?.textContent ?? null, notes: c.sim.interventions.all() }
  })
  assert.ok(marks.notes.some((n) => n.type === 'freezeBody' && n.part === fixture.box && n.on === true), JSON.stringify(marks.notes))
  assert.ok(marks.labels.some((l) => /Froze /.test(l)) && marks.labels.some((l) => /Operated Dock E-stop/.test(l)), marks.labels.join(' | '))
  assert.match(marks.cut ?? '', /^Exact replay until \d/)
  if (process.env.OIP_SHOT) await page.locator('.rec-strip').screenshot({ path: process.env.OIP_SHOT })
  console.log('timeline marks:', marks.labels.join(' | '), '|', marks.cut)

  assert.deepEqual(errors, [])
  console.log(`PASS: ${listed.length} program values, the frozen box and the interventions match at ${live.time} s, and from the saved file`)
} catch (err) {
  console.error('FAIL:', err.message)
  process.exitCode = 1
} finally {
  await browser.close()
  vite.kill()
}
