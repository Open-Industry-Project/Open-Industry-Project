// Run after npm run native:build. Use --browser or --native to isolate one host
// and --compare to inspect a saved pair without reopening either application.
// --simulation runs just the palletizer checks and keeps separate results.
// OIP_NATIVE_PLC=1 selects the separate build and saves the pair in native/plc/.
// Both hosts use the production editor, a fresh profile and the same scene compiler.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { nativeExe as exe, nativePlc, isolatedPlc } from '../scripts/lib/nativePaths.mjs'
import sharp from 'sharp'
import { startServer } from './_server.mjs'
import { cpuTimes, cpuBusyPct, hostCpuLimit, waitForHostCpu } from './_load.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { spawnedPids } from './_procs.mjs'
import { cleanShot } from './_shot.mjs'
import { loadReference } from './_reference.mjs'
import { frames } from './_viewport.mjs'
import { look, place, pose, settle, views, watchFloorPage } from './probes/floor-scenes.mjs'
import { interactions, monitorUploads } from './probes/viewport-metrics.mjs'
import { nativeReport } from './probes/native-report.mjs'
import { readTimings, frameTiming } from './probes/native-timing.mjs'
import { verifyNativeBeams } from './probes/native-beams.mjs'
import { verifyWorldHandoff } from './probes/world-handoff.mjs'

const simulationOnly = process.argv.includes('--simulation')
const output = resolve(process.env.OIP_NATIVE_RESULTS ?? 'e2e/out/native', isolatedPlc ? 'plc' : '.', simulationOnly ? 'simulation' : '.')
const count = Number(process.env.OIP_FRAMES ?? 120)
assert.ok(Number.isInteger(count) && count > 0)
const size = { width: 1712, height: 1006 }
const distDir = join(dirname(exe), 'dist')
const drain = page => page.evaluate(() => window.__oipNative?.idle())

async function browserDevice(browser) {
  const cdp = await browser.newBrowserCDPSession()
  const { gpu } = await cdp.send('SystemInfo.getInfo')
  await cdp.detach()
  return gpu.auxAttributes.glRenderer || gpu.devices[0]?.deviceString
}

// Include the GPU and utility processes in both samples. Private bytes count
// committed memory. Working sets can count shared pages in multiple processes.
async function memory(browser, child) {
  if (process.platform !== 'win32') return null
  const cdp = await browser.newBrowserCDPSession()
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  await cdp.detach()
  const ids = processInfo.map(p => p.id)
  if (child) ids.push(child.pid)
  assert.ok(ids.length && ids.every(Number.isSafeInteger))
  const extra = child ? '$ids += @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ' +
    child.pid + ' AND Name = \'oip-headless.exe\'" | Select-Object -ExpandProperty ProcessId); ' : ''
  // Chromium can retire a utility between the CDP snapshot and the process query.
  const cmd = '$ids = @(' + ids.join(',') + '); ' + extra + 'Get-Process | Where-Object { $_.Id -in $ids } | ' +
    'Select-Object Id,ProcessName,PrivateMemorySize64,WorkingSet64 | ConvertTo-Json -Compress'
  const rows = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true }))
  assert.ok(rows.length > 1 && (!child || rows.some(row => row.Id === child.pid)))
  return {
    processes: rows.length,
    breakdown: rows.map(row => ({
      type: processInfo.find(p => p.id === row.Id)?.type ?? row.ProcessName,
      privateMiB: +(row.PrivateMemorySize64 / 1048576).toFixed(1),
      workingSetMiB: +(row.WorkingSet64 / 1048576).toFixed(1),
    })),
    privateBytes: rows.reduce((n, row) => n + row.PrivateMemorySize64, 0),
    workingSetBytes: rows.reduce((n, row) => n + row.WorkingSet64, 0),
  }
}

// Count actual submissions independently. A busy native host may skip
// intermediate poses while the page continues to receive animation ticks.
async function sample({ camera, count }) {
  const { view, controller } = window.__oip
  const native = window.__oipNative
  const read = () => {
    const stats = view.getStats()
    return { ...stats, time: performance.now(), drawn: native ? native.metrics[3] : stats.submittedFrames,
      autonomous: native?.motion?.frames, direct: native?.motion?.direct,
      renderCpu: native?.metrics[4], sim: controller.lastFrame?.simTime ?? 0 }
  }
  const intervals = [], presents = []
  const x = camera && camera.px - camera.tx, z = camera && camera.pz - camera.tz
  await new Promise(requestAnimationFrame)
  const first = read()
  let previous = first
  for (let i = 1; i <= count; i++) {
    if (camera) {
      const a = .18 * Math.sin(i * 2 * Math.PI / count)
      const c = Math.cos(a), s = Math.sin(a)
      view.setCameraPose({ ...camera, px: camera.tx + x*c + z*s, pz: camera.tz + z*c - x*s }, { instant: true })
    }
    await new Promise(requestAnimationFrame)
    const next = read()
    intervals.push(next.time - previous.time)
    if (native && next.drawn > previous.drawn) presents.push(native.metrics[5])
    previous = next
  }
  const delta = key => previous[key] - first[key]
  const ticks = delta('frames'), drawn = delta('drawn'), ms = delta('time')
  const times = list => {
    list.sort((a,b) => a-b)
    return { samples: list.length, p50: list[Math.floor(list.length*.5)], p95: list[Math.floor(list.length*.95)] }
  }
  return {
    ticks, drawn, ms, tickHz: ticks*1000/ms, drawnHz: drawn*1000/ms,
    ...(native && !camera && { autonomous: delta('autonomous'), direct: delta('direct') }),
    tickMs: times(intervals), presentMs: native ? times(presents) : undefined,
    editorCpuMs: delta('cpuTotalMs')/ticks, nativeCpuMs: native ? delta('renderCpu')/drawn : undefined,
    gpuFrames: delta('gpuFrames'), gpuMs: delta('gpuFrames') ? delta('gpuTotalMs')/delta('gpuFrames') : null,
    simRate: camera ? undefined : 1000 * delta('sim') / ms,
  }
}

async function timing(page, camera) {
  // Every orbit returns to its starting camera. Play advances the world,
  // so a second sample there would time a different part of the cycle.
  const limit = camera ? hostCpuLimit() : 100
  const deadline = Date.now() + 180000
  const busySamples = []
  for (;;) {
    if (limit < 100) await waitForHostCpu(limit, deadline, 'camera orbit')
    await page.evaluate(sample, { camera, count: 32 })
    await page.evaluate(readTimings)
    const before = cpuTimes()
    const result = await page.evaluate(sample, { camera, count })
    result.cpuBusy = cpuBusyPct(before, cpuTimes())
    const trace = await page.evaluate(readTimings)
    if (trace) result.rust = frameTiming(trace)
    if (!result.ticks || !result.drawn) console.error(camera ? 'Orbit sample' : 'Play sample', result)
    assert.ok(result.ticks && result.drawn, 'No draws during measurement')
    if (result.cpuBusy <= limit) return busySamples.length ? { ...result, busySamples } : result
    busySamples.push(result)
  }
}

async function shot(page, native, path) {
  if (!native) return cleanShot(page, path)
  await page.evaluate(async () => {
    window.__oip.store.setState({ selectedIds: [] })
    const host = window.__oipNative
    await host.idle()
    const r = await fetch('/__native/' + host.token + '/capture', { method: 'POST' })
    if (!r.ok) throw Error('Capture failed ' + await r.text())
  })
  copyFileSync(join(output, 'viewport.png'), path)
}

async function scene(page, native, name, camera) {
  await look(page, camera)
  await settle(page)
  const path = join(output, (native ? 'native-' : 'browser-') + name + '.png')
  await shot(page, native, path)
  const info = await page.evaluate(() => {
    const { store, view } = window.__oip
    const { canvas, table, atlas } = view.session
    const tiles = new Set([...atlas.pages.entries()].map(([tile]) => tile))
    let releasedMipBytes = 0
    for (const tile of tiles) {
      if (tile.reload && !tile.pixels) releasedMipBytes += 4 * (4 * tile.size ** 2 - 1) / 3
    }
    const { pixelRatio, gpuTextureBytes, gpuBufferBytes, sceneDraws, textures, drawCalls } = view.getStats()
    const parts = store.getState().scene.parts.filter(part => part.type === 'part').length
    return { parts, width: canvas.width, height: canvas.height, pixelRatio, sceneDraws, textures, releasedMipBytes,
      gpuTextureBytes, gpuBufferBytes, drawCalls, instances: table.stats.instances, camera: view.cameraPose() }
  })
  assert.ok(info.drawCalls && info.textures && info.instances)
  if (name === 'palletizer') assert.equal(info.releasedMipBytes > 0, native, 'Unexpected decoded texture retention')
  if (name === 'dense') assert.equal(info.parts, 400)
  if (name === 'factory') assert.equal(info.parts, 1000)
  const orbit = await timing(page, camera)
  await drain(page)
  const counters = () => page.evaluate(() => window.__oipNative?.picks)
  const before = native && await counters()
  const { samples, hits, targets, pickMs, nextFrameMs, routes } = await page.evaluate(interactions)
  const after = before && await counters()
  const picks = after ? Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]])) : undefined
  if (picks) {
    assert.ok(picks.direct + picks.ordered > 0, 'Missing native pick samples')
    assert.equal(await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(e => e.initiatorType === 'xmlhttprequest' && e.name.includes('/__native/')).length), 0,
    'Production viewport used synchronous HTTP')
  }
  assert.ok(hits && nextFrameMs, 'Scene did not respond to picks')
  console.log(name, info.parts, orbit, { pickMs, nextFrameMs, picks, routes })
  return { ...info, orbit, samples, hits, targets, pickMs, nextFrameMs, picks, routes }
}

async function play(page) {
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 1 && !window.__oip.assetsBusy())
  const result = await timing(page)
  assert.ok(result.simRate > 0)
  console.log('Palletizer Play', result)
  await page.evaluate(() => window.__oip.controller.stop())
  await settle(page)
  return result
}

// Hold both editors at the same step boundaries. The worker still publishes
// frames while stepping. Its step timer excludes the separately timed PLC.
async function simulation(page, native, browser, child) {
  let memoryAt30s
  await page.exposeFunction('verifyLiveHandoff', baseline => page.evaluate(verifyWorldHandoff, { ...baseline, native: true }))
  await page.exposeFunction('capturePalletizer', async () => {
    await settle(page)
    // Include the active controller and its compiled code at the same paused step on both hosts.
    memoryAt30s = await memory(browser, child)
    await shot(page, native, join(output, (native ? 'native' : 'browser') + '-running.png'))
  })
  const result = await page.evaluate(async () => {
    const { controller: c, sim } = window.__oip
    const intervals = []
    const recording = c.recording.enabled
    const breakpoints = sim.flowFacts.breakpoints
    c.recording.enable(true)
    try {
      let previous = {}, from = 0, start = performance.now()
      c.run()
      c.setPaused(true)
      for (const until of [1, 30, 90]) {
        const reply = await c.stepBy({ until })
        const wallMs = performance.now() - start
        if (reply?.simTime !== until || reply.interrupted || reply.breakpoint)
          throw Error('Palletizer failed to reach ' + until + 's. Last step response ' + JSON.stringify(reply))
        const stats = sim.stepStats
        if (stats.physicsErrors?.steps) throw Error('Physics errors ' + JSON.stringify(stats.physicsErrors))
        const delta = key => stats[key] - (previous[key] ?? 0)
        const steps = delta('steps')
        intervals.push({
          from, until, steps, wallMs,
          workerMsPerStep: delta('totalMs') / steps,
          plcMsPerStep: delta('plcTotalMs') / steps,
          frames: delta('frames'),
          ...(stats.nativeSteps !== undefined && {
            nativeSteps: delta('nativeSteps'),
            nativePhysicsMs: delta('nativePhysicsMs'),
            nativePublications: delta('nativePublications'),
            nativePlcScans: delta('nativePlcScans'),
            ...(stats.nativePlcBodies !== undefined && { nativePlcBodies: delta('nativePlcBodies') }),
            nativePlcInputs: delta('nativePlcInputs'),
            nativePlcOutputs: delta('nativePlcOutputs'),
          }),
        })
        if (until === 30) await window.capturePalletizer()
        previous = stats
        from = until
        start = performance.now()
      }
      const { physics, hz, end, checks, finalWorld, cutoff } = await sim.readRun()
      const { recording: panel } = c
      // A step acknowledgement can precede the encoder's final paused sample.
      panel.flush()
      const deadline = performance.now() + 30000
      while (panel.history.end < end / hz || window.__oip.assetsBusy()) {
        if (panel.failed || performance.now() >= deadline) throw Error('Recording incomplete ' + JSON.stringify(panel.info()))
        await new Promise(resolve => requestAnimationFrame(resolve))
      }
      await window.__oipNative?.idle()
      try {
        panel.seek(1)
        while (panel.review.checking) await new Promise(resolve => requestAnimationFrame(resolve))
        if (!panel.review.verified || panel.review.state?.step !== hz) {
          const { unavailable, divergedBy, state } = panel.review
          throw Error('Palletizer recording did not verify the first checkpoint ' + JSON.stringify({
            unavailable, divergedBy, step: state?.step, samples: panel.history.count,
            start: panel.history.start, end: panel.history.end,
          }))
        }
      } finally { panel.leave() }
      const nativeWorld = previous.nativeWorld === true && sim.physicsInfo?.nativeWorld === true
      const variant = sim.physicsInfo?.variant
      if (nativeWorld) await window.verifyLiveHandoff({ end, hz, checks })
      return { physics, hz, end, checks, finalWorld, cutoff, intervals, plcThread: !!previous.plcThread,
        nativeWorld, nativeSceneCompiled: previous.nativeSceneCompiled === true,
        variant, sharedDraws: window.__oipNative?.forwarded,
        savedBytes: window.__oipNative?.bytesSaved }
    } finally {
      c.stop()
      sim.setFlowBreakpoints(breakpoints)
      c.recording.enable(recording)
    }
  })
  const { physics, hz, end, checks, finalWorld, cutoff, intervals } = result
  console.log('Palletizer fixed steps', { physics, hz, end, finalWorld, cutoff, intervals })
  assert.equal(result.variant, native ? 'rust-native' : 'rust-wasm')
  assert.equal(result.nativeWorld, native && nativePlc, 'Unexpected simulation host')
  assert.equal(result.nativeSceneCompiled, native && nativePlc, 'Unexpected palletizer scene compiler')
  if (native) {
    console.log('Shared cargo submissions', result.sharedDraws, 'pose bytes saved', result.savedBytes)
    assert.ok(result.sharedDraws > 0 && result.savedBytes > 0, 'No cargo reached the shared renderer path')
  }
  assert.equal(physics, 'rust')
  assert.equal(cutoff, undefined)
  assert.equal(end, hz * 90)
  assert.equal(checks.length, 90)
  assert.ok(checks.every((c, i) => c.step === (i+1)*hz && Number.isInteger(c.world) && Number.isInteger(c.plc)))
  assert.ok(Number.isInteger(finalWorld))
  for (const t of intervals) {
    assert.equal(t.steps, (t.until - t.from)*hz)
    assert.ok(Number.isFinite(t.workerMsPerStep) && Number.isFinite(t.plcMsPerStep))
    if (native) {
      assert.equal(t.nativeSteps, t.steps, 'Missing native physics steps')
      assert.ok(Number.isFinite(t.nativePhysicsMs) && t.nativePhysicsMs >= 0)
      assert.ok(Number.isInteger(t.nativePublications) && t.nativePublications >= 0)
      assert.ok(t.nativePlcScans > 0, 'No Rust PLC task releases')
      if (nativePlc) assert.equal(t.nativePlcBodies, t.nativePlcScans, 'A desktop PLC scan bypassed Rust execution')
      assert.equal(t.nativePlcInputs, t.nativePlcScans, 'Missing native input batches')
      // The first step publishes part inputs. At 60 Hz every later step releases at least one 10 ms scan.
      const outputs = nativePlc ? t.steps - Number(t.from === 0) : t.nativePlcScans
      assert.equal(t.nativePlcOutputs, outputs, 'Missing native output batches')
    } else assert.equal(t.nativeSteps ?? 0, 0)
  }
  await settle(page)
  await drain(page)
  return { ...result, memoryAt30s }
}

// Hold the page's main thread between two acknowledged draws. Native draws
// are counted separately from the editor's camera changes on either side.
async function stallEditor() {
  const { controller, view } = window.__oip
  const host = window.__oipNative
  await host.idle()
  const camera = view.cameraPose()
  // Ordinary Play can skip a request. Fence the starting counters as well.
  view.setCameraPose({ ...camera, px: camera.px - .05 }, { instant: true })
  await host.idle()
  const before = { ...host.motion }
  const submitted = view.getStats().submittedFrames
  const from = controller.lastFrame.simTime
  const start = performance.now()
  while (performance.now() - start < 400) { /* Deliberately prevent callbacks and animation ticks. */ }
  const blockedMs = performance.now() - start
  // Force a fresh acknowledgement even when the simulation is paused.
  view.setCameraPose({ ...camera, px: camera.px + .05 }, { instant: true })
  await host.idle()
  if (view.getStats().submittedFrames <= submitted) throw Error('Camera did not redraw after the page stall')
  const delta = key => host.motion[key] - before[key]
  const result = { from, until: controller.lastFrame.simTime, blockedMs,
    frames: delta('frames'), cargo: delta('cargo'), rigs: delta('rigs') }
  view.setCameraPose(camera, { instant: true })
  await host.idle()
  return result
}

// Use another run so the deliberate stalls cannot affect the timed intervals.
async function autonomousMotion(page) {
  try {
    await page.evaluate(async () => {
      const c = window.__oip.controller
      c.run()
      c.setPaused(true)
      const reply = await c.stepBy({ until: 53 })
      if (reply?.simTime !== 53 || reply.interrupted || reply.breakpoint) throw Error('Failed to reach robot motion')
      const stats = window.__oip.sim.stepStats
      if (stats.nativeWorld && !stats.nativeSceneCompiled) throw Error('Play needed the script compiler')
      return stats.nativeWorld === true
    }).then(world => assert.equal(world, nativePlc, 'Unexpected live motion host'))
    await settle(page)
    const baseline = await page.evaluate(async () => {
      await window.__oipNative.idle()
      const before = window.__oipNative.motion
      window.__oip.controller.setPaused(false)
      return before
    })
    await page.waitForFunction(before => window.__oip.controller.lastFrame?.simTime > 53 &&
      window.__oipNative.motion.sharedRigs > before.sharedRigs && window.__oipNative.motion.direct > before.direct,
      baseline, { timeout: 15000 })
    const directBeforeStall = await page.evaluate(() => window.__oipNative.motion.direct) - baseline.direct
    const stalls = []
    const total = key => stalls.reduce((n, sample) => n + sample[key], 0)
    for (let i = 0; i < 6; i++) {
      stalls.push(await page.evaluate(stallEditor))
      if (total('cargo') && total('rigs')) break
    }
    const sharedRigs = await page.evaluate(async () => {
      const c = window.__oip.controller
      c.setPaused(true)
      const reply = await c.stepBy({ steps: 0 })
      if (!reply || reply.interrupted) throw Error('Failed to pause after the page stall')
      return window.__oipNative.motion.sharedRigs
    }) - baseline.sharedRigs
    await settle(page)
    const paused = await page.evaluate(stallEditor)
    const result = { sharedRigs, directBeforeStall, stalls, paused }
    console.log('Native motion during page stalls', result)
    assert.ok(sharedRigs > 0 && total('frames') > 0, 'No independent native redraws')
    assert.ok(total('cargo') > 0, 'Native redraws did not move cargo')
    assert.ok(total('rigs') > 0, 'Native redraws did not move rig links')
    assert.equal(paused.from, paused.until)
    assert.deepEqual([paused.frames, paused.cargo, paused.rigs], [0, 0, 0], 'Native motion continued after pause')
    return result
  } finally {
    await page.evaluate(() => window.__oip.controller.stop())
    await settle(page)
    await drain(page)
  }
}

async function smoke(page) {
  await look(page, pose([3, 5, 8, 0, .5, 0]))
  const target = await page.evaluate(() => {
    const { store, view } = window.__oip
    for (const part of store.getState().scene.parts) {
      if (part.type !== 'part' || part.locked || part.parent) continue
      const [x, y, z] = part.position
      const p = view.worldToScreen(x + .6, y, z)
      if (!p.visible || document.elementFromPoint(p.x, p.y) !== view.session.canvas) continue
      if (view.pickPart(p.x, p.y) === part.id) return { x: p.x, y: p.y, id: part.id, position: part.position }
    }
  })
  assert.ok(target, 'Could not find a visible part')
  const { x, y, id } = target
  await page.evaluate(() => {
    window.clickMs = new Promise(done => window.addEventListener('pointerdown', () => {
      const t = performance.now()
      const host = window.__oipNative
      // The first rAF runs after the editor has processed the click. Native
      // idle also waits for the host's reply to the resulting submission.
      const presented = host?.idle().then(() => performance.now() - t)
      requestAnimationFrame(async () => done({ editorMs: performance.now() - t, acknowledgedMs: await presented }))
    }, { capture: true, once: true }))
  })
  await page.mouse.click(x, y)
  await page.waitForFunction(id => window.__oip.store.getState().selectedIds.includes(id), id, { timeout: 5000 })
  const clickMs = await page.evaluate(() => window.clickMs)
  await page.keyboard.press('w')
  await frames(page, 2)
  const handle = await page.evaluate(() => {
    const { view } = window.__oip
    const [x, y, z] = view.session.tools.transform.state.center
    const a = view.worldToScreen(x, y, z), b = view.worldToScreen(x+1, y, z)
    const d = Math.hypot(b.x-a.x, b.y-a.y)
    const dx = (b.x-a.x)/d, dy = (b.y-a.y)/d
    for (let r = 60; r <= 110; r += 3) {
      const x = a.x + dx*r, y = a.y + dy*r
      if (view.pickGizmoHandle(x, y) === 'x' && document.elementFromPoint(x, y) === view.session.canvas) return { x, y, dx, dy }
    }
  })
  assert.ok(handle, 'Translate handle was not pickable')
  await page.mouse.move(handle.x, handle.y)
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.dx*40, handle.y + handle.dy*40, { steps: 5 })
  await page.mouse.up()
  await drain(page)
  const moved = await page.evaluate(id => window.__oip.store.getState().scene.parts.find(p => p.id === id).position, id)
  assert.notDeepEqual(moved, target.position)
  await page.keyboard.press('Control+z')
  await page.waitForFunction(({ id, position }) =>
    window.__oip.store.getState().scene.parts.find(p => p.id === id).position.every((n,i) => n === position[i]), target)
  await page.keyboard.press('Control+Shift+P')
  await page.locator('.palette-input').waitFor({ state: 'visible' })
  assert.ok(await page.locator('.palette-input').evaluate(el => el === document.activeElement))
  await page.keyboard.press('Escape')
  await page.locator('.palette').waitFor({ state: 'hidden' })
  const width = await page.evaluate(() => window.__oip.view.session.canvas.width)
  await page.keyboard.press('Control+Shift+F11')
  await page.waitForFunction(w => window.__oip.view.session.canvas.width !== w, width, { timeout: 5000 })
  await drain(page)
  await page.keyboard.press('Control+Shift+F11')
  await page.waitForFunction(w => window.__oip.view.session.canvas.width === w, width)
  await drain(page)
  // Opening the Inspector and restoring the docks can put the original
  // pick under a panel. Target the resized canvas for the wheel event.
  const center = await page.waitForFunction(() => {
    const canvas = window.__oip.view.session.canvas
    const rect = canvas.getBoundingClientRect()
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
    return document.elementFromPoint(x, y) === canvas && { x, y }
  }, null, { timeout: 5000 })
  const point = await center.jsonValue()
  await page.mouse.move(point.x, point.y)
  const eye = await page.evaluate(() => window.__oip.view.cameraPose().py)
  await page.mouse.wheel(0, -100)
  await page.waitForFunction(y => window.__oip.view.cameraPose().py !== y, eye, { timeout: 5000 })
  console.log('PASS selection, translate, undo, palette focus, viewport resize and zoom')
  return clickMs
}

async function measure(native, url) {
  const host = native ? 'native' : 'browser'
  let browser, child, page
  try {
    const start = performance.now()
    if (native) {
      const { openNative } = await import('./_native-window.mjs')
      ;({ browser, child, page } = await openNative({ dir: output, size, exe }))
    } else {
      browser = await launchWebGpu()
      page = await browser.newPage({ viewport: size, deviceScaleFactor: 1, serviceWorkers: 'block' })
    }
    const errors = []
    watchFloorPage(page, errors)
    page.on('console', m => { if (m.type() === 'error') console.error(m.text().slice(0, 240)) })
    if (!native) {
      await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
      await page.goto(url + '?scene=demo&hook&webgpu&gfx=high&plcthread=0', { waitUntil: 'domcontentloaded' })
    }
    await settle(page)
    await drain(page)
    const result = await page.evaluate(() => ({
      backend: window.__oip.view.getStats().backend, sceneMs: performance.now(),
      width: innerWidth, height: innerHeight, dpr: devicePixelRatio, isolated: crossOriginIsolated,
      rendererWasm: performance.getEntriesByType('resource').some(r => /oip_(renderer|webgl).*\.wasm/.test(r.name)),
    }))
    result.startupMs = performance.now() - start
    result.gpuLease = !!process.env.OIP_E2E_LEASE
    result.browser = browser.version()
    result.device = native ? readFileSync(join(output, 'device.txt'), 'utf8').trim() : await browserDevice(browser)
    if (!native) result.webgpu = await page.evaluate(async () => {
      const { vendor, architecture, description } = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })).info
      return { vendor, architecture, description }
    })
    console.log(host, result)
    assert.equal(result.backend, native ? 'Native' : 'WebGPU')
    assert.equal(result.rendererWasm, !native)
    assert.ok(result.isolated)
    if (!simulationOnly) {
      const demoPose = await page.evaluate(() => window.__oip.view.restingPose())
      result.palletizer = await scene(page, native, 'palletizer', demoPose)
      result.palletizer.memory = await memory(browser, child)
      result.palletizer.play = await play(page)
    }
    const replayRoutes = []
    const watchReplay = request => {
      const route = /\/replay\/(world|frames)\//.exec(request.url())
      if (route) replayRoutes.push(route[1])
    }
    if (native) page.on('request', watchReplay)
    result.simulation = await simulation(page, native, browser, child)
    if (native) {
      page.off('request', watchReplay)
      result.replayRoutes = replayRoutes
      if (result.simulation.nativeWorld) {
        assert.deepEqual(replayRoutes, ['world'], 'The paused palletizer seek must use the standalone Rust worker')
        // The handoff probe deliberately hits a flow breakpoint. Return from
        // Events and the timeline to the same Parts dock as the browser.
        await page.evaluate(() => {
          window.__oip.controller.recording.timeline(false)
          window.__oip.store.revealPanel('catalog')
        })
        if (!simulationOnly) await page.waitForFunction(height =>
          window.__oip.view.session.canvas.height === height && !window.__oip.assetsBusy(), result.palletizer.height)
      }
      result.autonomousMotion = await autonomousMotion(page)
    }
    if (!simulationOnly && native) await page.evaluate(monitorUploads)
    for (const name of simulationOnly ? [] : ['dense', 'factory']) {
      const before = native && await page.evaluate(() => window.sceneUploads)
      const start = performance.now()
      if (name === 'dense') await place(page, 'large')
      else {
        await loadReference(page, { stations: 500 })
        await settle(page)
      }
      await drain(page)
      const loadMs = performance.now() - start
      const camera = pose(name === 'dense' ? views.large.inside : [74, 30, 64, 47, 0, 34])
      const uploads = native ? await page.evaluate(start => Object.fromEntries(Object.entries(window.sceneUploads)
        .map(([name, value]) => [name, value - start[name]])), before) : undefined
      result[name] = { loadMs, uploads, ...await scene(page, native, name, camera), memory: await memory(browser, child) }
    }
    if (!simulationOnly) result.pointer = await smoke(page)
    if (native && !simulationOnly) await verifyNativeBeams(page, output)
    assert.deepEqual(errors, [])
    writeFileSync(join(output, host + '.json'), JSON.stringify(result, null, 2) + '\n')
    return result
  } finally {
    await browser?.close()
    if (child?.pid && spawnedPids.has(child.pid)) child.kill()
  }
}

async function compare(a, b) {
  const web = a.simulation, nativeSim = b.simulation
  for (const key of ['physics', 'hz', 'end', 'plcThread']) {
    assert.equal(nativeSim[key], web[key], 'Palletizer differs in ' + key)
  }
  assert.equal(nativeSim.checks.length, web.checks.length)
  for (const [i, check] of web.checks.entries()) {
    assert.deepEqual(nativeSim.checks[i], check, 'First palletizer hash mismatch at step ' + check.step)
  }
  assert.equal(nativeSim.finalWorld, web.finalWorld, 'Final palletizer world differs')
  console.log('PASS matching world and PLC hashes at', web.checks.length, 'checkpoints across', web.end, 'steps')
  const comparison = {}
  for (const name of simulationOnly ? ['running'] : ['palletizer', 'running', 'dense', 'factory']) {
    for (const key of name === 'running' ? [] : ['camera','width','height','pixelRatio','parts','textures','instances','targets']) {
      assert.deepEqual(a[name][key], b[name][key], name + ' differs in ' + key)
    }
    const images = await Promise.all(['native','browser'].map(host =>
      sharp(join(output, host + '-' + name + '.png')).removeAlpha().raw().toBuffer({ resolveWithObject: true })))
    const [native, web] = images
    assert.equal(native.info.width, web.info.width)
    assert.equal(native.info.height, web.info.height)
    let total = 0, large = 0
    for (let i = 0; i < web.data.length; i++) {
      const diff = Math.abs(native.data[i] - web.data[i])
      total += diff
      if (diff > 10) large++
    }
    const mean = total / web.data.length
    comparison[name] = { mean, fractionOver10: large / web.data.length }
    console.log(name, 'mean RGB difference', mean, 'fraction above 10', large / web.data.length)
  }
  writeFileSync(join(output, 'parity.json'), JSON.stringify(comparison, null, 2) + '\n')
  if (!simulationOnly) nativeReport(output, a, b, comparison)
  assert.ok(Object.values(comparison).every(row => row.mean < 2), 'Inspect matched images in ' + output)
}

if (process.argv.includes('--compare')) {
  const read = host => JSON.parse(readFileSync(join(output, host + '.json'), 'utf8'))
  await compare(read('browser'), read('native'))
  process.exit(0)
}
if (!process.argv.includes('--browser') && !existsSync(exe)) {
  if (!process.env.OIP_E2E_LEASE) throw Error('Build the Windows native editor with npm run native:build')
  console.log('SKIP Build the Windows native editor before running the comparison')
  process.exit(0)
}
mkdirSync(output, { recursive: true })
const { url, vite } = await startServer({ production: true, distDir })
try {
  const native = !process.argv.includes('--browser') && await measure(true, url)
  const web = !process.argv.includes('--native') && await measure(false, url)
  if (web && native) await compare(web, native)
} finally { vite.kill() }
