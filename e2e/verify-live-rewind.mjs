// "Resume from here" on a running project. A run that goes back has to
// repeat the uninterrupted one step for step, and stay an ordinary run: cargo, forces and online edits still work,
// and what it records next can be replayed.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { nativeExe } from '../scripts/lib/nativePaths.mjs'
import { openNative } from './_native-window.mjs'
import { spawnedPids } from './_procs.mjs'
import { startServer } from './_server.mjs'

const size = { width: 1400, height: 900 }
const program = `VAR_INPUT Moving : BOOL; END_VAR
VAR_OUTPUT RunBelt : BOOL; END_VAR
VAR Count : DINT; Hold : BOOL; END_VAR
RunBelt := NOT Hold;
Hold := FALSE;
Count := Count + 1;`

/** Runs in the page. */
async function scenario({ program }) {
  const { controller: c, sim, store } = window.__oip
  const must = (ok, what, got) => { if (!ok) throw Error(what + ': ' + JSON.stringify(got)) }
  const near = (a, b) => Math.abs(a - b) < 1e-9
  const until = async (test, what) => {
    const end = performance.now() + 10000
    while (!test()) {
      if (performance.now() > end) throw Error('Timed out: ' + (typeof what === 'function' ? what() : what))
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  /** Positions by id: ids are stable within a run, rows are not. */
  const pose = () => {
    const f = c.lastFrame
    return Object.fromEntries(Array.from(f.ids).slice(0, f.count).map((id, i) => [id, Array.from(f.positions.slice(i * 3, i * 3 + 3))]).sort())
  }
  const go = async t => {
    const done = await c.stepBy({ until: t })
    must(done && !done.interrupted && near(done.simTime, t), 'step to ' + t, done)
  }
  const inspect = async t => {
    // The recording worker delivers its packets after the step has returned.
    await until(() => c.recording.history.end >= t, 'recording of ' + t)
      c.recording.seek(t)
    await until(() => c.recording.review.verified && near(c.recording.review.state.time, t),
      () => 'replay of ' + t + JSON.stringify([c.recording.time, c.recording.history.end, { ...c.recording.review, host: 0, display: 0, session: 0, original: 0 }]))
  }

  c.recording.enable(true)
  c.run()
  c.setPaused(true)
  await go(4)
  sim.setForces({ Hold: true })
  await go(5)
  const at5 = { pose: pose(), count: sim.plcState.watch.Count }
  sim.setForces({})
  await go(8)
  const at8 = { pose: pose(), count: sim.plcState.watch.Count }
  must(Object.keys(at8.pose).length >= 2, 'boxes on the line', at8)
  must(at8.count > at5.count, 'program running', at8)
  const [first] = Object.keys(at8.pose)
  const travel = at8.pose[first][0] - at5.pose[first][0]
  must(Math.abs(travel - 0.45) < 0.03, 'three seconds at 0.15 m/s', travel)

  // Go back to 4.5 s. The hold is on there, and the later release has not happened.
  await inspect(4.5)
  must(c.canResume, 'can resume')
  const start = performance.now()
  must(await c.resumeFromStep(), 'rewind refused')
  const ms = performance.now() - start
  must(sim.forces.Hold === true, 'forces of that moment', sim.forces)
  must(store.getState().paused && !c.recording.preview, 'back on the live world, paused')
  must(c.recording.history.end <= 4.5 + 1e-9, 'later history dropped', c.recording.history.end)
  await go(5)
  must(JSON.stringify(pose()) === JSON.stringify(at5.pose), 'positions at 5 s', [pose(), at5.pose])
  must(sim.plcState.watch.Count === at5.count, 'scan count at 5 s', [sim.plcState.watch.Count, at5.count])
  sim.setForces({})
  await go(8)
  must(JSON.stringify(pose()) === JSON.stringify(at8.pose), 'positions at 8 s', [pose(), at8.pose])
  must(sim.plcState.watch.Count === at8.count, 'scan count at 8 s', [sim.plcState.watch.Count, at8.count])
  await until(() => c.recording.history.end > 7.9, 'recording goes on')

  // A different future from 6 s: an online edit and a moved box. The document stays as it was.
  const document = JSON.stringify(store.getState().scene.parts)
  await inspect(6)
  must(await c.resumeFromStep(), 'second rewind refused')
  await go(6.5)
  const before = sim.plcState.watch.Count
  store.setStProgram(program.replace('Count + 1', 'Count + 100'))
  must(await c.applyProgram() === true, 'online edit')
  const f = c.lastFrame
  const row = Array.from(f.kinds).slice(0, f.count).findIndex(kind => kind === 0)
  const id = f.ids[row]
  sim.grabBody(id)
  sim.setGrabbedPose(id, [0.5, 3, 0], [0, 0, 0, 1])
  await go(8)
  must(sim.plcState.watch.Count - before > 1000, 'edited program', sim.plcState.watch.Count - before)
  must(pose()[id][1] > 2, 'the dragged box is up in the air', pose()[id])
  sim.releaseBody(id)
  await go(9)
  must(JSON.stringify(store.getState().scene.parts) === document, 'the document did not change')

  // Back before the edit: the first program is attached again, and says so.
  await inspect(6.25)
  must(await c.resumeFromStep(), 'third rewind refused')
  await go(6.5)
  const back = sim.plcState.watch.Count
  must(back === before, 'first program', [back, before])
  await go(7)
  const more = sim.plcState.watch.Count - back
  must(more > 10 && more < 100, 'first program after the time of the edit', more)
  must(await c.applyProgram() === true, 'the edit can be applied again')
  await go(7.5)
  must(sim.plcState.watch.Count - back > 1000, 'the edit applied again')
  // A fix can add variables in front of the others. They start at their initial values, and nothing else changes.
  // The table can be a view of the controller's memory. Read it by name.
  const pick = w => ({ Count: w.Count, Extra: w.Extra, Late: w['Late.Q'] })
  // A code edit that changes nothing publishes the Watch at once, after the scan that is due.
  store.setStProgram(store.getState().stProgram + ' ')
  must(await c.applyProgram() === true, 'the same program again')
  await sim.stepBy({ steps: 0 })
  const kept = pick(sim.plcState.watch)
  store.setStProgram(program.replace('VAR_OUTPUT', 'VAR Extra : LREAL := 2.5; Late : TON; END_VAR\nVAR_OUTPUT')
    .replace('Count := Count + 1;', 'Count := Count + 1; Late(IN := TRUE, PT := T#200ms); Extra := Extra + 1.0;'))
  must(await c.applyProgram() === true, 'an edit with added variables')
  await sim.stepBy({ steps: 0 })
  const moved = pick(sim.plcState.watch)
  must(moved.Extra === 2.5 && moved.Late === false && moved.Count === kept.Count, 'values right after the edit', [moved, kept])
  sim.setForces({ Extra: 9 })
  await go(8)
  const grown = pick(sim.plcState.watch)
  must(grown.Extra === 9 && grown.Late === true, 'the added variables run and can be forced', grown)
  must(grown.Count > moved.Count && grown.Count - moved.Count < 100, 'the counter carries on', [grown, moved])
  await inspect(7.25)
  must(await c.resumeFromStep(), 'rewind to before the variables')
  await go(7.5)
  must(!('Extra' in sim.plcState.watch), 'the added variables are gone', pick(sim.plcState.watch))
  must(await c.applyProgram() === true, 'the added variables can be applied again')
  await sim.stepBy({ steps: 0 })
  must(sim.plcState.watch.Count === moved.Count && sim.plcState.watch.Extra === 2.5, 'the same values after the same edit', [pick(sim.plcState.watch), moved])
  await go(8)
  // The branch replays from its own recording.
  await inspect(6.75)
  c.recording.leave()
  const { runtime } = sim.stepStats
  c.stop()
  return { ms: Math.round(ms), runtime, boxes: Object.keys(at8.pose).length }
}

/** An agent's loop through the app's own tools: see a fault, go back, fix the program, and carry on. Runs in the page. */
async function agentLoop({ program }) {
  const { controller, sim, store } = window.__oip
  const { callAgentTool } = await import('/src/editor/agent/tools.ts')
  const must = (ok, what, got) => { if (!ok) throw Error('agent: ' + what + ': ' + JSON.stringify(got)) }
  const call = (name, args) => callAgentTool({ store, controller }, name, args)
  const ok = async (name, args) => {
    const r = await call(name, args)
    must(r.ok, name + ' ' + JSON.stringify(args), r.error)
    return r.value
  }
  const boxes = () => {
    const f = controller.lastFrame
    return JSON.stringify(Array.from(f.ids).slice(0, f.count).map((id, i) => [id, ...f.positions.slice(i * 3, i * 3 + 3)]).sort((a, b) => a[0] - b[0]))
  }
  const step = until => ok('control_sim', { action: 'step', until })
  const broken = program.replace('Count := Count + 1;', 'Count := Count + 1;\nIF Count > 300 THEN Count := Count / (Count - Count); END_IF;')

  // What the line does with the good program all along.
  store.loadStProgram(program)
  controller.run()
  await ok('control_sim', { action: 'pause' })
  await step(4)
  await step(8)
  const good = { boxes: boxes(), count: sim.plcState.watch.Count }
  controller.stop()

  store.loadStProgram(broken)
  controller.run()
  await ok('control_sim', { action: 'pause' })
  await step(2)
  await step(8)
  must(controller.plcFault, 'the program faults', controller.plcFault)
  const late = await call('control_sim', { action: 'rewind', time: 7.5 })
  must(!late.ok && /division by zero/i.test(late.error), 'a time after the fault names the fault', late)
  const back = await ok('control_sim', { action: 'rewind', time: 2 })
  must(back.simTime === 2 && back.rewoundFrom === 8 && controller.lastFrame?.simTime === 2, 'back at 2 s', back)
  must(store.getState().stProgram === broken, 'the document keeps its program')

  // An edit that changes an existing variable is declined, and the run keeps its program.
  store.setStProgram(program.replace('Count : DINT;', 'Count : LINT;'))
  must(!(await call('control_sim', { action: 'apply_program' })).ok, 'a changed declaration is refused')
  await ok('set_program', { source: program })
  must((await ok('control_sim', { action: 'apply_program' })).applied === true, 'the fix is applied')
  must((await ok('control_sim', { action: 'apply_program' })).applied === false, 'the second time there is nothing to apply')
  await step(8)
  must(!controller.plcFault, 'no fault after the fix', controller.plcFault)
  must(sim.plcState.watch.Count === good.count, 'scan count', [sim.plcState.watch.Count, good.count])
  must(boxes() === good.boxes, 'box positions', [boxes(), good.boxes])
  controller.stop()
  return good.count
}

async function check(page, name, kind) {
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', line => { if (line.type() === 'error' || line.text().includes('[sim]')) console.log(line.text()) })
  await page.waitForFunction(() => window.__oip?.controller && window.__oip.getPackage?.('oip.belt-conveyor'), null, { timeout: 120000 })
  await page.evaluate(program => {
    const { store } = window.__oip
    store.loadScene({ version: 4, parts: [
      { id: 'line', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 0.8, 0], rotationY: 0,
        params: { runTag: 'RunBelt', runningTag: 'Moving', speed: 0.15, enableComms: true } },
      { id: 'feed', type: 'part', packageId: 'oip.box-spawner', position: [0.4, 1.3, 0], rotationY: 0, params: { boxesPerMinute: 30 } },
    ] })
    store.loadStProgram(program)
  }, program)
  const result = await page.evaluate(scenario, { program })
  assert.equal(result.runtime?.kind, kind)

  // The same thing from the Replay panel.
  await page.evaluate(async () => {
    const { controller: c } = window.__oip
    c.run()
    c.setPaused(true)
    // A long step publishes one frame, and the timeline needs one on each side of the seek.
    await c.stepBy({ until: 1 })
    await c.stepBy({ until: 3 })
    while (!(c.recording.history.end >= 3)) await new Promise(resolve => setTimeout(resolve, 20))
    c.recording.seek(2)
  })
  const button = page.getByRole('button', { name: 'Resume from here' })
  await button.waitFor()
  await page.waitForFunction(() => window.__oip.controller.canResume, null, { timeout: 30000 })
  if (process.argv.includes('--shots')) await page.screenshot({ path: 'e2e/_dbg-live-rewind.png' })
  await button.click()
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime === 2, null, { timeout: 30000 })
  await page.evaluate(() => window.__oip.controller.stop())
  // The page can only load the tools' source from the dev server.
  if (kind === 'wasm') console.log('agent tools: fixed a fault from an earlier step, scans', await page.evaluate(agentLoop, { program }))
  assert.deepEqual(errors, [])
  console.log('PASS', name, result)
}

let browser, server, child
try {
  if (process.argv.includes('--native')) {
    const dir = resolve('e2e/out/native-rewind')
    mkdirSync(dir, { recursive: true })
    server = await startServer({ production: true, distDir: join(dirname(nativeExe), 'dist') })
    const opened = await openNative({ dir, size, exe: nativeExe })
    ;({ browser, child } = opened)
    await check(opened.page, 'native desktop', 'native')
  } else {
    server = await startServer()
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: size })
    await page.routeWebSocket(url => url.hostname === 'localhost' && url.port === String(server.port) && url.searchParams.has('token'), () => {})
    await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
    await page.goto(`http://localhost:${server.port}/app/?hook`)
    await check(page, 'web', 'wasm')
  }
} finally {
  await browser?.close()
  if (child && spawnedPids.has(child.pid)) child.kill()
  server?.vite?.kill()
}
