// Run the normal editor, with its actual worker, controls and rendering surface.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { startServer } from './_server.mjs'
import { author, replay } from './_wgpuWorkflows.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { sceneSettled } from './_settle.mjs'
import { cleanShot } from './_shot.mjs'

const direct = process.argv.includes('--webgl')
const { url, vite } = await startServer()
const shots = process.env.OIP_VIEW_SHOTS ?? mkdtempSync(join(tmpdir(), 'oip-viewport-'))
mkdirSync(shots, { recursive: true })
const browser = await launchWebGpu()
const initialize = async page => {
  await page.addInitScript(direct => {
    localStorage.setItem('oip-web/tutorial-done','1')
    if (direct) Object.defineProperty(navigator,'gpu',{value:undefined})
    else if (typeof GPUAdapter !== 'undefined') {
      const requestDevice = GPUAdapter.prototype.requestDevice
      const devices = []
      GPUAdapter.prototype.requestDevice = async function(...args) {
        const d = await requestDevice.apply(this,args)
        if (d.label === 'Factory') devices.push(d)
        return d
      }
      window.factoryDevices = devices
    }
  },direct)
}
const errors = []
const viewport = { width: 1280, height: 820 }
let baseline
const open = async (missing = false) => {
  const page = await browser.newPage({ viewport, serviceWorkers: 'block' })
  page.setDefaultTimeout(60000)
  page.on('pageerror', e => { console.error('page error', e.stack); errors.push(e.message) })
  page.on('console', m => {
    if (/WebGL: INVALID|Error while parsing WGSL|Invalid (Command|Render)|While calling \[Device/.test(m.text())) errors.push(m.text())
    if (m.type() === 'error' || m.type() === 'warning') console.log(m.type(),m.text())
  })
  await initialize(page)
  let unavailable = missing
  let requests = 0
  let glRequests = 0
  await page.route('**/oip_webgl_bg*.wasm*', route => {
    if (route.request().resourceType() === 'fetch') glRequests++
    return unavailable === 'both' ? route.abort() : route.continue()
  })
  await page.route('**/oip_renderer_bg*.wasm*', route => {
    console.log('renderer request',route.request().url(),route.request().resourceType())
    if (route.request().resourceType() === 'fetch') requests++
    return unavailable ? route.abort() : route.continue()
  })
  await page.goto(url + '?scene=demo&hook')
  if (missing === 'both') {
    await page.locator('.viewport-fallback button').waitFor()
    assert.equal(requests, 1)
    assert.equal(glRequests, 1)
    assert.equal(await page.locator('canvas[data-renderer]').count(), 0)
    const parts = await page.evaluate(() => {
      if (window.__THREE__) throw Error('A second renderer initialized while offline')
      window.retainedStore = window.__oip.store
      return window.retainedStore.getState().scene.parts.map(p => p.id)
    })
    unavailable = false
    await page.locator('.viewport-fallback button').click()
    await page.waitForFunction(() => window.__oip.view?.getStats().frames > 2)
    assert.deepEqual(await page.evaluate(() => window.retainedStore === window.__oip.store &&
      window.__oip.store.getState().scene.parts.map(p => p.id)), parts)
    assert.equal(await page.locator('.viewport-fallback').count(), 0)
  }
  await page.waitForFunction(() => window.__oip?.store.getState().scene.parts.length > 1 &&
    window.__oip.assetsBusy?.() === false && !!window.__oip.controller && window.__oip.view.getStats().frames > 2)
  await sceneSettled(page)
  await page.evaluate(() => window.__oip.view.whenPartsRevealed())
  console.log('startup', await page.evaluate(() => {
    const files = performance.getEntriesByType('resource')
    const fetched = files.filter(f => f.transferSize > 0)
    const bytes = list => list.reduce((n,f) => n+f.encodedBodySize,0)
    return { elapsedMs: Math.round(performance.now()), files: fetched.length, wireBytes: bytes(fetched),
      scripts: bytes(fetched.filter(f => /\.js(\?|$)/.test(f.name))),
      wasm: bytes(fetched.filter(f => /\.wasm(\?|$)/.test(f.name))),
      renderer: bytes(fetched.filter(f => /oip_renderer/.test(f.name))) }
  }))
  console.log('stopped', missing || 'editor', requests, await page.evaluate(() => window.__oip.view.getStats()))
  assert.equal(await page.evaluate(() => !!window.__THREE__),false, 'unexpected Three.js runtime at startup')
  if (!missing) baseline = await page.evaluate(() => window.__oip.view.cameraPose())
  assert.equal(requests, direct ? 0 : missing === 'both' ? 2 : 1)
  assert.equal(glRequests, direct || missing ? 1 : 0)
  await active(page)
  await page.evaluate(pose => {
    const {view} = window.__oip
    view.setCameraPose(pose, {instant:true})
    view.setProjection('perspective')
  },baseline)
  await shot(page,missing ? 'restored-' + missing : 'stopped')
  const backend = await page.evaluate(() => window.__oip.view.getStats().backend)
  assert.equal(backend,direct || missing === 'gpu' ? 'WebGL' : 'WebGPU')
  // Capture a camera feed with the canvas at rest. WebGL must finish the
  // read even when the editor has no reason to submit another image.
  const feed = await page.evaluate(async () => {
    const { viewer, navigation } = window.__oip.view.session
    const read = () => viewer.capture(navigation.camera.matrix, 128, 96)
    let timeout
    try {
      return await Promise.race([
        (async () => {
          const first = await read()
          const second = await read()
          return [first.length, second.length, new Set(second).size]
        })(),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(Error('Idle camera read stalled')), 10000)
        }),
      ])
    } finally { clearTimeout(timeout) }
  })
  assert.deepEqual(feed.slice(0, 2), [128 * 96 * 4, 128 * 96 * 4])
  assert.ok(feed[2] > 8, 'empty camera feed')

  await page.evaluate(() => {
    window.__oip.controller.recording.enable(true)
    window.__oip.controller.run()
  })
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 1 && !window.__oip.assetsBusy())
  return { page, requests: () => direct ? glRequests : requests }
}
const active = page => page.waitForFunction(() => {
  const {view, assetsBusy} = window.__oip
  const c = document.querySelector('canvas[data-renderer=wgpu]')
  return !assetsBusy() && view.getStats().drawPath === 'wgpu' &&
    c?.clientWidth && c.width >= c.clientWidth && c.height >= c.clientHeight &&
    c.parentElement.querySelectorAll(':scope > canvas').length === 1 && getComputedStyle(c).pointerEvents !== 'none'
})
const shot = async (page,name) => {
  const path = join(shots,name+'.png')
  await cleanShot(page,path)
  const image = sharp(path)
  const {channels} = await image.stats()
  assert.ok(channels[0].stdev > 10,'empty frame: '+name)
  return image.resize(96,64,{fit:'fill'}).removeAlpha().raw().toBuffer()
}
const restore = async page => {
  const before = await page.evaluate(async direct => {
    const {view,store} = window.__oip
    const canvas = document.querySelector('canvas[data-renderer=wgpu]')
    window.originalCanvas = canvas
    const frames = view.getStats().frames
    const selection = store.getState().selectedIds
    if (direct) {
      const loss = canvas.getContext('webgl2').getExtension('WEBGL_lose_context')
      const lost = new Promise(resolve => canvas.addEventListener('webglcontextlost',resolve,{once:true}))
      const restored = new Promise(resolve => canvas.addEventListener('webglcontextrestored',resolve,{once:true}))
      loss.loseContext()
      await lost
      await new Promise(requestAnimationFrame)
      loss.restoreContext()
      await restored
    } else {
      const d = window.factoryDevices.at(-1)
      d.destroy()
      await d.lost
    }
    return { frames,selection }
  },direct)
  await page.waitForFunction(({frames,direct}) =>
    (direct || window.factoryDevices.length === 2) && window.__oip.view.getStats().frames >= frames + 5 &&
    !window.__oip.assetsBusy(),{frames:before.frames,direct},{timeout:15000})
  await active(page)
  assert.ok(await page.evaluate(() => window.originalCanvas === document.querySelector('canvas[data-renderer=wgpu]')))
  assert.deepEqual(await page.evaluate(() => window.__oip.store.getState().selectedIds),before.selection)
  await cleanShot(page,join(shots,'restored.png'),{deselect:false})
  const pixels = name => sharp(join(shots,name+'.png')).resize(192,128,{fit:'fill'}).removeAlpha().raw().toBuffer()
  const difference = diff(await pixels('selected'),await pixels('restored'))
  console.log('Device recovery, mean pixel error',difference)
  assert.ok(difference < 1.5,'frame changed after device recovery')
}
const diff = (a,b) => a.reduce((sum,x,i) => sum+Math.abs(x-b[i]),0)/a.length
const exerciseDemo = async () => {
  const {page,requests} = await open()
  try {
    await active(page)
    assert.equal(requests(),1)
    await page.evaluate(() => window.__oip.controller.setPaused(true))
    const initial = await shot(page,'paused')
    const stats = await page.evaluate(async () => {
      const {view} = window.__oip
      const pose = view.cameraPose()
      const x = pose.px - pose.tx, z = pose.pz - pose.tz
      const first = view.getStats()
      let live = 0
      for (let i=1;i<=60;i++) {
        const s = Math.sin(i*.01), c = Math.cos(i*.01)
        view.setCameraPose({...pose, px:pose.tx+x*c+z*s, pz:pose.tz+z*c-x*s},{instant:true})
        await new Promise(requestAnimationFrame)
        if (view.getStats().drawPath === 'wgpu') live++
      }
      const last = view.getStats()
      return { live, orbitMs:(last.cpuTotalMs-first.cpuTotalMs)/(last.frames-first.frames),
        draws:last.drawCalls, triangles:last.triangles, t:window.__oip.controller.lastFrame.simTime }
    })
    console.log('Editor orbit',stats)
    assert.equal(stats.live,60)
    const orbit = await shot(page,'orbit')
    assert.ok(diff(initial,orbit)>2, 'orbit did not move the visible camera')
    await page.setViewportSize({ width:1148,height:790 })
    await active(page)
    await page.evaluate(() => {
      const {store} = window.__oip
      store.select(store.getState().scene.parts.find(p => p.packageId).id)
    })
    await active(page)
    await cleanShot(page,join(shots,'selected.png'), { deselect: false })
    await restore(page)
    await page.evaluate(() => window.__oip.store.select(null))
    await active(page)
    await page.evaluate(() => window.__oip.controller.setPaused(false))
    await page.waitForFunction(t => window.__oip.controller.lastFrame.simTime > t + 4 && !window.__oip.assetsBusy(),stats.t)
    await active(page)
    await shot(page,'playing')
    await replay(page,shots)
    const stop = async () => {
      await page.evaluate(() => window.__oip.controller.stop())
      await active(page)
      assert.equal(await page.locator('canvas[data-renderer=wgpu]').count(),1)
    }
    await stop()
    await page.evaluate(() => window.__oip.controller.run())
    await active(page)
    assert.equal(requests(),1)
    await stop()
    const catalog = await page.evaluate(async () => {
      const { getPartThumbnails,getBundledThumbnails,view,store } = window.__oip
      const parts = [...(await getPartThumbnails()).entries()]
      const bundled = await getBundledThumbnails()
      const expected = store.getState().bundledPackages.map(p => p.id)
      const empty = []
      for (const [id,data] of [...parts,...bundled]) {
        const image = new Image()
        image.src = data
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = image.width
        canvas.height = image.height
        const ctx = canvas.getContext('2d')
        ctx.drawImage(image,0,0)
        const pixels = ctx.getImageData(0,0,image.width,image.height).data
        let solid = 0
        for (let i=3;i<pixels.length;i+=4) if (pixels[i] > 40) solid++ // the despawner is 25% opaque
        if (solid < 10 || solid === image.width*image.height) empty.push(id)
      }
      return { builtIns: parts.map(([id]) => id), expected: expected.length, total: bundled.length, empty,
        missing: expected.filter(id => !bundled.some(b => b[0] === id)), frames: view.getStats().frames }
    })
    console.log('Rust catalog',catalog)
    assert.equal(catalog.builtIns.length,2)
    assert.ok(catalog.total > 0)
    assert.deepEqual(catalog.missing,[])
    assert.deepEqual(catalog.empty,[])
    await active(page)
    assert.equal(await page.evaluate(() => !!window.__THREE__),false,'Three.js was loaded during editor use')
  } catch (error) {
    console.error('Editor state',await page.evaluate(() => {
      if (!window.__oip) return document.readyState
      const {view,store,controller} = window.__oip
      return { stats:view.getStats(), running:store.getState().running, selected:store.getState().selectedIds,
        warm:view.heldParts(), t:controller.lastFrame?.simTime }
    }))
    throw error
  } finally { await page.close() }

  if (!direct) for (const failure of ['gpu', 'both']) {
    const { page: recovered } = await open(failure)
    try {
      await recovered.waitForFunction(() => window.__oip.controller.lastFrame.simTime > 2 && !window.__oip.assetsBusy())
      await active(recovered)
      await shot(recovered, 'running-after-' + failure)
    } finally { await recovered.close() }
  }
}
try {
  if (!process.argv.includes('--author')) await exerciseDemo()
  const editor = await browser.newPage({viewport:{width:1520,height:900},serviceWorkers:'block'})
  editor.on('pageerror', e => { console.error('page error', e.stack); errors.push(e.message) })
  editor.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(m.type(),m.text())
    if (/WebGL: INVALID|Error while parsing WGSL|Invalid (Command|Render)|While calling \[Device/.test(m.text())) errors.push(m.text())
  })
  await initialize(editor)
  await editor.goto(url + '?hook')
  await editor.waitForFunction(() => !!window.__oip?.view)
  await sceneSettled(editor)
  await editor.waitForFunction(() => localStorage.getItem('oip-web/document-id') !== null)
  try { await author(editor,shots) }
  catch (err) {
    console.log('At',editor.url(),await editor.evaluate(() => {
      const s = window.__oip?.store.getState()
      return { name:s?.projectName,selected:s?.selectedIds, parts:s?.scene.parts.length,mode:s?.mode }
    }))
    throw err
  } finally { await editor.close() }
  assert.deepEqual(errors,[])
  console.log('Editor Play, orbit, resize, selection, restart and unavailable module passed',shots)
} finally {
  await browser.close()
  vite.kill('SIGTERM')
}
