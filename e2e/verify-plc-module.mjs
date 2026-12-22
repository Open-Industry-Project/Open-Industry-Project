// A project's compiled program (src/plc/moduleHost.ts, src/core/project/projectModule.ts) running in the real page: on a
// worker of its own beside the Rust world, on the sim's clock, with forces, faults, Pause and Step, Stop and Play. Most of it is about a
// module that misbehaves: one that never returns must end its own program and nothing else. The modules are the
// hand-assembled ones the unit tests use (src/plc/moduleFixture.ts).
// With PLC_MODULE_DIR set to a folder holding line.wasm, line.json (its manifest), line.st and parts.json, it also holds that module against
// the app's engine running the same text.
// Run: node e2e/verify-plc-module.mjs [--headed]
/* global process, console, window, localStorage, Buffer, atob, performance */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'
import { fixtureManifest, fixtureModule } from '../src/plc/moduleFixture.ts'

const { port: PORT, vite } = await startServer()
const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}
const BELT = [{ id: 'belt', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 0.8, 0], rotationY: 0, params: { shapePreset: 'custom', segments: [[3, 0]], width: 0.8, standHeight: 0.8, speed: 0.5, runTag: 'Run', runningTag: 'Eye' } }]

const modules = new Map()
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const served = (name, wasm, manifest) => modules.set(name, { name, b64: Buffer.from(wasm).toString('base64'), manifest })
const fixture = (name, options = {}, more = {}) => served(name, fixtureModule(options), { ...fixtureManifest(sha(fixtureModule(options))), ...more })
fixture('good')
fixture('hanginit', { hangInit: true })
fixture('steal', { imports: 'steal' })
fixture('grow', { pages: 2000 })
fixture('old', {}, { oip: 2 })

/** put a module in the open document, as a project loaded with one holds it */
const put = (page, name) =>
  page.evaluate(async (m) => {
    const { projectModule } = await import('/src/core/project/projectModule.ts')
    window.__oip.store.setPlcModule(m && projectModule(m.name, Uint8Array.from(atob(m.b64), (c) => c.charCodeAt(0)), m.manifest))
  }, name === null ? null : modules.get(name))

async function open(module, parts = BELT, query = '') {
  // Each fixture opens in a fresh browser context with empty storage.
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('dialog', (d) => {
    errors.push(`dialog: ${d.message()}`)
    void d.dismiss()
  })
  await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* private mode */ } })
  await page.goto(`http://localhost:${PORT}/app/${query}`)
  await page.waitForFunction(() => !!window.__oip?.store && !!window.__oip?.controller, null, { timeout: 120000, polling: 200 })
  await page.evaluate((p) => {
    const st = window.__oip.store
    st.loadScene({ version: st.getState().scene.version, parts: p })
    st.loadStProgram('')
  }, parts)
  if (module) await put(page, module)
  return { page, errors }
}
const run = (page) => page.evaluate(() => window.__oip.controller.run())
const stop = async (page) => {
  await page.evaluate(() => window.__oip.controller.stop())
  await page.waitForFunction(() => window.__oip.store.getState().running === false, null, { timeout: 15000 })
}
const status = (page) => page.evaluate(() => window.__oip.controller.programStatus)
const value = (page, k) => page.evaluate((key) => window.__oip.controller.plcWatch?.[key], k)
const steps = (page) => page.evaluate(() => window.__oip.sim.stepStats?.steps ?? 0)
const until = (page, fn, arg, ms = 30000) => page.waitForFunction(fn, arg, { timeout: ms, polling: 50 }).then(() => true, () => false)
const counting = (page, over = 50) => until(page, (n) => (window.__oip.controller.plcWatch?.['L1.Count'] ?? 0) > n, over, 90000)
const set = (page, k, v) => page.evaluate(([key, val]) => window.__oip.controller.writePlcValue(key, val), [k, v])
const detached = (page, ms) => until(page, () => window.__oip.controller.programStatus?.attached === false, null, ms)
const goesOn = async (page) => {
  const a = await steps(page)
  await page.waitForTimeout(700)
  return (await steps(page)) > a
}

try {
  {
    const { page, errors } = await open('good')
    await run(page)
    check('the module scans in the page', await counting(page), JSON.stringify(await status(page)))
    const s = await page.evaluate(() => ({ ...window.__oip.sim.stepStats }))
    check('...in the Rust world, with no script worker', s.runtime?.kind === 'wasm' && s.rustSteps > 0 && !s.plcThread, JSON.stringify(s.runtime))
    // the belt answers Eye when it runs and Run follows Eye, so the two hold each other: a force starts them, and they stay
    check('a belt stands until told', (await value(page, 'L1.Run')) === false)
    const refusal = await page.evaluate(() => window.__oip.controller.forcePlcValue('L1.Run', 'TRUE'))
    check('the program accepts a force on Run', refusal === null, refusal)
    check('a force reaches the belt, and the program reads its answer', await until(page, () => window.__oip.controller.plcWatch?.['L1.Eye'] === true))
    const released = await page.evaluate(() => {
      window.__oip.controller.releasePlcForces()
      return window.__oip.controller.plcWatch['L1.Count']
    })
    check('the belt and the program stay on after release', await until(page, (n) => {
      const w = window.__oip.controller.plcWatch
      return w?.['L1.Count'] > n + 10 && w['L1.Eye'] === true && w['L1.Run'] === true
    }, released))
    const [count, at] = await page.evaluate(() => [window.__oip.controller.plcWatch['L1.Count'], window.__oip.controller.plcWatch['L1.At']])
    check('its clock is its scans times 10 ms, in milliseconds', at === count * 10, `${count} scans, ${at} ms`)
    await page.evaluate(() => window.__oip.controller.setPaused(true))
    await page.waitForTimeout(400)
    const c0 = await value(page, 'L1.Count')
    await page.waitForTimeout(800)
    check('Pause stops its clock', (await value(page, 'L1.Count')) === c0, `${c0}`)
    const step = async (n) => {
      await page.evaluate((k) => window.__oip.sim.stepBy({ steps: k }), n)
      await page.waitForTimeout(300)
      return value(page, 'L1.Count')
    }
    const c1 = await step(1)
    const c2 = await step(60)
    check('60 steps are 100 scans', c2 - c1 === 100, `${c2 - c1}`)
    await page.evaluate(() => window.__oip.controller.setTimeScale(8))
    const behind = []
    for (let k = 0; k < 8; k++) {
      await page.evaluate(() => window.__oip.controller.setPaused(false))
      await page.waitForTimeout(400 + 23 * k)
      await page.evaluate(() => window.__oip.controller.setPaused(true))
      await page.waitForTimeout(300)
      behind.push(await page.evaluate(() => window.__oip.controller.lastFrame.simTime - window.__oip.controller.plcWatch['L1.Count'] * 0.01))
    }
    check('paused at 8x, the values shown are the ones it stopped at', behind.length === 8 && behind.every((s) => Math.abs(s) <= 0.031), behind.map((s) => s.toFixed(3)).join(' '))
    await page.evaluate(() => { window.__oip.controller.setTimeScale(1); window.__oip.controller.setPaused(false) })
    const facts = await page.evaluate(async () => {
      const { surfaceFor, factsFor } = await import('/src/editor/program/programWorkerClient.ts')
      const { readyModule } = await import('/src/editor/program/plcModule.ts')
      const module = readyModule(window.__oip.store.getState())
      const s = await surfaceFor({ source: '', controller: null, scanMs: 10, module })
      const f = await factsFor({ source: '', controller: null, scanMs: 10, compose: true, simulated: [], tags: { '': ['Run'] }, module })
      return { bindable: s.bindable, kinds: f.facts.main.kinds }
    })
    check('the Inspector and Problems are answered from its manifest', facts.bindable.includes('L1.Run') && facts.kinds.Run === 'boolean', JSON.stringify(facts))

    await counting(page, 400)
    const before = await value(page, 'L1.Count')
    await stop(page)
    await run(page)
    check('Stop and Play start it over', await until(page, (n) => { const c = window.__oip.controller.plcWatch?.['L1.Count'] ?? 0; return c > 0 && c < n }, before))

    await set(page, 'L1.Mode', '2')
    check('a division by zero stops the program', await detached(page, 10000))
    check('...and says what and where', /division by zero at line\.st:7/.test((await status(page)).error ?? ''), (await status(page)).error)
    check('...and the physics goes on', await goesOn(page))
    await stop(page)
    await run(page)
    check('...and the next Play runs it', await counting(page, 20))

    await set(page, 'L1.Mode', '3')
    await until(page, () => window.__oip.controller.plcWatch?.['L1.Grown'] !== 0)
    check('it cannot grow its memory', (await value(page, 'L1.Grown')) === -1)
    await set(page, 'L1.Mode', '0')

    const t0 = performance.now()
    await set(page, 'L1.Mode', '1')
    check('a scan that never returns stops the program', await detached(page, 15000), `${((performance.now() - t0) / 1000).toFixed(1)} s`)
    check('...and says so', /did not answer/.test((await status(page)).error ?? ''), (await status(page)).error)
    check('...and the simulation goes on', (await page.evaluate(() => window.__oip.store.getState().running)) && (await goesOn(page)))
    await stop(page)
    await run(page)
    check('...and the next Play runs it, on a new worker', await counting(page, 20))

    // (Stop with the hanging scan out is plcThread.test.ts's: here the write and the Stop arrive together)
    await page.evaluate(() => { window.__oip.controller.writePlcValue('L1.Mode', '1'); window.__oip.controller.stop() })
    await page.waitForTimeout(3500)
    await run(page)
    check('a module told to hang and stopped at once leaves a Play that works', await counting(page, 20), JSON.stringify(await status(page)))

    // the project's tests run it too
    const tests = await page.evaluate(async () => {
      const { runProjectTests } = await import('/src/editor/project/projectTestsRun.ts')
      const { PROJECT_VERSION } = await import('/src/core/project/project.ts')
      const scene = window.__oip.store.getState().scene
      const project = { version: PROJECT_VERSION, name: 't', packages: [], scene, stProgram: '', module: window.__oip.store.getState().plcModule, tests: [{ name: 'counts', duration: 2, checks: [{ at: 1, tag: 'L1.Count', min: 90, max: 110 }] }, { name: 'fails', duration: 1, checks: [{ at: 0.5, tag: 'L1.Count', equals: -5 }] }] }
      return (await runProjectTests(project)).map((r) => [r.name, r.ok, r.error ?? r.result?.checks?.[0]?.detail])
    })
    check('project tests run the module', tests[0]?.[1] === true && tests[1]?.[1] === false && !/never appeared/.test(tests[1]?.[2] ?? ''), JSON.stringify(tests))
    // it is the project's: saved with it, and there after a reload with nothing said to bring it back
    await stop(page)
    await page.waitForTimeout(2500)
    const savedAs = await page.evaluate(async () => { const p = JSON.parse((await window.__oip.savedProject()) ?? 'null'); return { version: p?.version, has: !!p?.module, byHash: !!p?.module?.localAsset && !p?.module?.data } })
    check('the working copy is saved with it, in a format from 8 on', savedAs.version >= 8 && savedAs.has, JSON.stringify(savedAs))
    await page.reload()
    await page.waitForFunction(() => !!window.__oip?.store && !!window.__oip?.controller, null, { timeout: 120000, polling: 200 })
    check('it is there after a reload', await until(page, () => window.__oip.store.getState().plcModule?.name === 'good'))
    await run(page)
    check('...and runs', await counting(page, 20), JSON.stringify(await status(page)))
    await stop(page)
    await page.evaluate(() => window.__oip.store.loadStProgram('PROGRAM M\nVAR Text : DINT; END_VAR\nText := Text + 1;\nEND_PROGRAM\n'))
    await put(page, 'good')
    await run(page)
    check('with both, the module runs and the text does not', (await counting(page, 20)) && (await page.evaluate(async () => {
      const { watchKeysOf } = await import('/src/core/watchTable.ts')
      return !watchKeysOf(window.__oip.controller.plcWatch).some((k) => /Text/.test(k))
    })))
    await stop(page)
    await page.evaluate(() => window.__oip.store.undo())
    await run(page)
    check('undo takes it out, and the text runs again', await until(page, () => (window.__oip.controller.plcWatch?.['M.Text'] ?? window.__oip.controller.plcWatch?.Text ?? 0) > 5), JSON.stringify(await status(page)))
    check('no page errors and no hang dialog', errors.length === 0, errors.slice(0, 3).join(' | '))
    await page.close()
  }
  {
    // beside a second controller, whose program is still the project's text
    const { page, errors } = await open('good')
    await page.evaluate(() => {
      const st = window.__oip.store
      st.loadStProgram('PROGRAM Station\nVAR N : DINT; END_VAR\nN := N + 1;\nEND_PROGRAM\n')
      st.loadScene({ ...st.getState().scene, plcs: ['Line', 'Cell'].map(name => ({ name, runsOn: 'app', protocol: 'modbus', connect: true })) })
      st.setController({ tasks: [{ name: 'East', intervalMs: 10, priority: 1, plc: 'Cell' }], programs: [{ name: 'B', type: 'Station', task: 'East' }] })
    })
    await put(page, 'good')
    await run(page)
    check('a module runs beside another controller', await counting(page, 150) && (await value(page, 'B.N')) > 100, JSON.stringify([await value(page, 'B.N'), await status(page)]))
    await page.evaluate(() => window.__oip.controller.setPaused(true))
    await page.waitForTimeout(500)
    const taken = await page.evaluate(async () => {
      const c = window.__oip.controller
      const later = { count: c.plcWatch['L1.Count'], other: c.plcWatch['B.N'], cutoff: c.lastFrame.replayCut ?? null }
      return { ...later, refused: await c.rewindTo(60) }
    })
    await page.waitForTimeout(500)
    const back = [await value(page, 'L1.Count'), await value(page, 'B.N')]
    check('a paused run goes back to an earlier step, with both programs', taken.refused === null && taken.cutoff === null && back.every(n => n >= 98 && n <= 101) && taken.count > 150, JSON.stringify({ taken, back }))
    await page.evaluate(() => window.__oip.controller.setPaused(false))
    check('...and runs on from there', await counting(page, 200))
    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '))
    await page.close()
  }
  {
    const { page, errors } = await open('hanginit')
    const t0 = performance.now()
    await run(page)
    check('a module that never starts is stopped', await detached(page, 30000) || /did not start/.test((await status(page)).error ?? ''), `${((performance.now() - t0) / 1000).toFixed(1)} s`)
    await until(page, () => /did not start/.test(window.__oip.controller.programStatus?.error ?? ''), null, 20000)
    check('...and says so', /did not start/.test((await status(page)).error ?? ''), (await status(page)).error)
    check('...and the physics goes on', await goesOn(page))
    const t1 = performance.now()
    const hung = await page.evaluate(async () => {
      const { runProjectTests } = await import('/src/editor/project/projectTestsRun.ts')
      const { PROJECT_VERSION } = await import('/src/core/project/project.ts')
      const scene = window.__oip.store.getState().scene
      return runProjectTests({ version: PROJECT_VERSION, name: 't', packages: [], scene, stProgram: '', module: window.__oip.store.getState().plcModule, tests: [{ name: 'x', duration: 1, checks: [{ at: 0.5, tag: 'L1.Count', equals: 1 }] }] }).then(() => 'resolved', (e) => e.message)
    })
    check('a test of it is stopped, and the page was never blocked', /did not return from a scan/.test(hung), `${((performance.now() - t1) / 1000).toFixed(1)} s, ${hung}`)
    check('no page errors and no hang dialog', errors.length === 0, errors.slice(0, 3).join(' | '))
    await page.close()
  }
  for (const [what, module, query, says] of [
    ['a module with an import off the list', 'steal', '', /imports oip\.steal/],
    ['a module that asks for too much memory', 'grow', '', /MB of memory/],
    ['a module of another interface version', 'old', '', /interface version 2/],
    ['a module with no worker of its own to run on', 'good', '?plcthread=0', /worker of its own/],
  ]) {
    const { page } = await open(module, BELT, query)
    await page.evaluate(() => window.__oip.store.setStProgram('PROGRAM M\nVAR Text : DINT; END_VAR\nText := Text + 1;\nEND_PROGRAM\n'))
    await run(page)
    await until(page, () => !!window.__oip.controller.programStatus?.error, null, 20000)
    const st = await status(page)
    check(`${what} is refused`, says.test(st.error ?? '') && !st.attached, st.error ?? JSON.stringify(st))
    check('...and the text is not run in its place', await page.evaluate(async () => {
      const { watchKeysOf } = await import('/src/core/watchTable.ts')
      const w = window.__oip.controller.plcWatch
      return !w || !watchKeysOf(w).some((k) => /Text|Count/.test(k) && w[k] !== 0)
    }))
    await page.close()
  }
  if (process.env.PLC_MODULE_DIR) {
    const dir = process.env.PLC_MODULE_DIR
    served('line', readFileSync(join(dir, 'line.wasm')), JSON.parse(readFileSync(join(dir, 'line.json'), 'utf8')))
    const st = readFileSync(join(dir, 'line.st'), 'utf8')
    const parts = JSON.parse(readFileSync(join(dir, 'parts.json'), 'utf8'))
    const marks = [1, 2, 3, 4, 5, 5.5, 6, 6.5, 7, 7.5, 8, 9, 10]
    const trip = async (module, text) => {
      const { page, errors } = await open(module, parts)
      if (text) await page.evaluate((t) => window.__oip.store.loadStProgram(t), text)
      await page.evaluate(() => { window.__oip.sim.frameTap = (f) => { window.__frame = f } })
      await run(page)
      await page.evaluate(() => window.__oip.controller.setPaused(true))
      await until(page, () => window.__oip.controller.programStatus?.attached === true)
      await page.waitForTimeout(3000)
      const rows = []
      for (const t of marks) {
        await page.evaluate((u) => window.__oip.sim.stepBy({ until: u }), t)
        await page.waitForTimeout(250)
        rows.push(await page.evaluate(() => {
          const w = window.__oip.controller.plcWatch
          const pick = {}
          for (const k of ['L1.Eye', 'L1.Run', 'L1.Range', 'L1.Speed', 'L1.Creeping', 'L1.Held', 'L1.Elapsed', 'L1.Scans', 'L1.Count', 'L1.Dwell.Q', 'L1.Dwell.ET', 'L1.Boxes.CV']) pick[k] = w?.[k]
          const f = window.__frame
          const i = f?.partIds ? [...f.partIds].indexOf('box') : -1
          return { w: pick, x: i >= 0 ? f.positions[i * 3] : null }
        }))
      }
      const thread = await page.evaluate(() => window.__oip.sim.stepStats?.plcThread)
      await page.close()
      return { rows, errors, thread }
    }
    const m = await trip('line', null)
    const o = await trip(null, st)
    const off = m.rows.flatMap((r, i) => (JSON.stringify(r) === JSON.stringify(o.rows[i]) ? [] : [`t=${marks[i]} ${JSON.stringify(r)} / ${JSON.stringify(o.rows[i])}`]))
    check(`the compiled line and the app's engine agree at ${marks.length} times, every value and where the box is`, off.length === 0 && m.rows.every((r) => typeof r.x === 'number') && m.rows.at(-1).w['L1.Scans'] > 900, off[0] ?? JSON.stringify(m.rows.at(-1)))
    check('...and it was not idle', m.rows.some((r) => r.w['L1.Held']) && m.rows.some((r) => r.w['L1.Creeping']) && m.rows.at(-1).w['L1.Count'] === 1, `thread ${m.thread}/${o.thread}`)
    check('...with no page errors', m.errors.length + o.errors.length === 0, [...m.errors, ...o.errors].join(' | '))
  }
} finally {
  await browser.close()
  vite?.kill()
}
console.log(failures === 0 ? '\nverify-plc-module: all checks passed' : `\nverify-plc-module: ${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
