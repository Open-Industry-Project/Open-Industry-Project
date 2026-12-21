// Open a project from disk, step it in the native editor and compare with the CLI.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { nativeExe as exe, nativePlc } from '../scripts/lib/nativePaths.mjs'
import { openNative } from './_native-window.mjs'
import { startServer } from './_server.mjs'
import { spawnedPids } from './_procs.mjs'
import { verifyWorldBus } from './probes/world-bus.mjs'

const dir = resolve('e2e/out/native-project')
mkdirSync(dir, { recursive: true })
const project = resolve('examples/projects/jam-detect')
const headless = join(dirname(exe), 'oip-headless.exe')
const plan = join(dir, 'jam-detect.world.json')
const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
try {
  execFileSync(process.execPath, ['scripts/native-world.mjs', '--project', project, '--out', plan],
    { encoding: 'utf8', windowsHide: true, timeout: 90000 })
  const expected = JSON.parse(execFileSync(headless, ['--world', plan, '--steps', '120'],
    { encoding: 'utf8', windowsHide: true, timeout: 90000 }))
  const { browser, child, page } = await openNative({ dir, project, size: { width: 1440, height: 960 }, exe })
  page.on('pageerror', e => console.error(e))
  page.on('console', m => { if (m.type() === 'error') console.error(m.text().slice(0, 350)) })
  try {
    const ready = () => page.waitForFunction(() => window.__oip?.controller && !window.__oip.assetsBusy(), null, { timeout: 90000 })
    await ready()
    const read = () => page.evaluate(() => {
      const { store } = window.__oip
      return [store.getState().projectName, store.getState().scene.parts.length, store.demoSession]
    })
    assert.deepEqual(await read(), ['Jam Detection', 3, false])
    const actual = await page.evaluate(async () => {
      const { controller, sim, store } = window.__oip
      controller.recording.enable(true)
      controller.run()
      controller.setPaused(true)
      await controller.stepBy({ steps: 120 })
      const { end, checks, finalWorld, physics } = await sim.readRun()
      const { nativePlcBodies, nativeGuidedSteps, nativeWorld, nativeSceneCompiled } = sim.stepStats
      if (nativeWorld) {
        if (!nativeSceneCompiled) throw Error('The conveyor layout required the script compiler')
        sim.writePlcVars({ Start: true })
        await controller.stepBy({ steps: 120 })
        const active = await sim.readRun()
        if (!sim.stepStats.nativeWorld || sim.stepStats.nativeGuidedSteps <= nativeGuidedSteps ||
            active.end !== 240 || active.checks.at(-1).plc === checks.at(-1).plc) {
          throw Error('The idle guided line failed to wake for Start ' + JSON.stringify({ stats: sim.stepStats,
            idleSteps: nativeGuidedSteps, end: active.end, checks: [checks.at(-1), active.checks.at(-1)] }))
        }
        // Moving the sensor switches the guided line to native contact physics
        // in-process. Verify the world stays native and keeps its guided history.
        const scene = store.getState().scene
        const parts = scene.parts.map(part => {
          if (part.id !== 'eye') return part
          const [x, y, z] = part.position
          return { ...part, position: [x + 0.2, y, z] }
        })
        let failure
        const onError = sim.onError
        sim.onError = error => { failure = error; onError(error) }
        try {
          sim.update({ ...scene, parts })
          const reply = await controller.stepBy({ steps: 60 })
          const moved = await sim.readRun()
          if (failure) throw Error(failure)
          if (!reply || reply.interrupted || !sim.stepStats.nativeWorld || moved?.end !== 300 ||
              moved.inputs.at(-1)?.step !== 240 || active.checks.some(({ world, plc }, i) =>
                moved.checks[i].world !== world || moved.checks[i].plc !== plc)) {
            throw Error('The sensor edit lost or changed guided history')
          }
        } finally {
          sim.onError = onError
        }
      }
      controller.stop()
      return { end, checks, finalWorld, nativePlcBodies, nativeGuidedSteps, physics, nativeWorld: nativeWorld === true }
    })
    assert.equal(actual.physics, 'industrial', 'Jam Detection must keep its guided layout')
    // With no cargo and no velocity change the Rust queue settles on its
    // first solve. The compatibility host invalidates it on the first PLC output.
    if (nativePlc) assert.equal(actual.nativeGuidedSteps, 1)
    else assert.equal(actual.nativeGuidedSteps, expected.nativeGuidedSteps)
    expected.nativeWorld = nativePlc
    for (const key of ['end', 'checks', 'finalWorld', 'nativePlcBodies', 'physics', 'nativeWorld']) {
      assert.deepEqual(actual[key], expected[key], key)
    }
    // A reload reads the imported library row after the one-use token is spent.
    assert.equal(await page.evaluate(async () => (await fetch('/__native/' + window.__oipNative.token + '/project',
      { method: 'POST' })).ok), false)
    await page.reload()
    await ready()
    assert.deepEqual(await read(), ['Jam Detection', 3, false])
    console.log('PASS native project import, CLI hashes and library reload', actual)
    if (nativePlc) await verifyWorldBus(page, { native: true })
  } finally {
    await browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
} finally {
  await vite.kill()
}
