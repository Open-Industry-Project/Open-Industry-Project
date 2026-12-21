// Run after npm run build. The same editor, assets, camera, simulation step and browser for each pass.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { serveDist } from '../_edge-server.mjs'
import { startServer } from '../_server.mjs'
import { launchWebGpu } from '../_webgpuBrowser.mjs'
import { sceneSettled } from '../_settle.mjs'
import { cleanShot } from '../_shot.mjs'
import { loadReference } from '../_reference.mjs'
import { instrument, sample, interactions } from './viewport-metrics.mjs'

const args = process.argv.slice(2)
const option = (name,fallback) => {
  const i = args.indexOf('--'+name)
  return i === -1 ? fallback : Number(args[i+1])
}
const stations = option('stations',400)
const frames = option('frames',120)
const passes = option('passes',1)
const output = process.env.OIP_VIEW_SHOTS ?? 'e2e/out/comparison'
mkdirSync(output,{recursive:true})
const baseline = process.env.OIP_REFERENCE_DIST
const referenceServer = baseline && !args.includes('--rust') ? await serveDist(0, '127.0.0.1', resolve(baseline)) : null
const server = await serveDist()
process.env.OIP_SHARED_PORT = String(server.port)
const {url,vite} = await startServer()
const browser = await launchWebGpu()
const results = []
const targets = new Map()
const poses = new Map()
const pixels = new Map()
const failures = []
const ms = () => performance.now()
const framesOf = (page,n) => page.evaluate(async n => {
  for (let i=0;i<n;i++) await new Promise(requestAnimationFrame)
},n)
const round = (_,value) => typeof value === 'number' ? Math.round(value*1000)/1000 : value
const settled = async page => {
  await sceneSettled(page)
  await page.evaluate(() => window.__oip.view.whenPartsRevealed())
  await page.waitForFunction(() => !window.__oip.assetsBusy() && !window.__oip.view.heldParts() &&
    !window.__oip.view.warming?.size && !window.__oip.view.warmQueue?.size)
  await framesOf(page,2)
}

async function snapshot(page,name,key) {
  const file = join(output,name+'-'+key+'.png')
  await cleanShot(page,file)
  const image = sharp(file)
  const {width,height} = await image.metadata()
  const {channels} = await image.stats()
  assert.ok(channels[0].stdev>10,'Blank '+name)
  const rgb = await image.resize(320,192,{fit:'fill'}).removeAlpha().raw().toBuffer()
  let error = null
  if (pixels.has(key)) {
    const prior = pixels.get(key)
    assert.equal(width,prior.width)
    assert.equal(height,prior.height)
    error = rgb.reduce((sum,v,i)=>sum+Math.abs(v-prior.rgb[i]),0)/rgb.length
  } else pixels.set(key,{rgb,width,height})
  return {width,height,meanChannelError:error}
}

async function collect(page,cdp) {
  await cdp.send('HeapProfiler.collectGarbage')
  await framesOf(page,2)
  const {metrics} = await cdp.send('Performance.getMetrics')
  const stat = await page.evaluate(() => {
    const {view,store} = window.__oip
    const s = view.getStats()
    return {parts:store.getState().scene.parts.length,geometry:s.geometries,textures:s.textures,
      gpuBytes:window.viewportMetrics.memory(),residentBuffers:s.gpuBufferBytes,residentTextures:s.gpuTextureBytes,
      sceneDraws:s.sceneDraws,triangles:s.triangles}
  })
  return {...stat, heapBytes:metrics.find(m=>m.name==='JSHeapUsedSize')?.value}
}

async function runScene(page,cdp,label,sampleName,pose) {
  const lock = async () => {
    await page.evaluate(p => {
      const {view} = window.__oip
      view.setProjection('perspective')
      view.setCameraPose(p,{instant:true})
    },pose)
    await settled(page)
    await framesOf(page,15)
    const current = await page.evaluate(() => window.__oip.view.cameraPose())
    for (const k in pose) assert.ok(Math.abs(pose[k]-current[k])<.001,'camera mismatch '+k+' '+JSON.stringify(current))
  }
  const timing = async orbit => {
    const task = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m=>m.name==='TaskDuration').value
    const before = await task()
    const stats = await page.evaluate(sample,{frames,orbit,pose})
    const after = await task()
    return {...stats,mainThreadPercent:(after-before)*100000/stats.ms}
  }
  await lock()
  const result = {pose,stopped:await snapshot(page,label,sampleName+'-stopped')}
  result.memory = await collect(page,cdp)
  result.orbit = await timing(true)
  await lock()
  result.interaction = await page.evaluate(interactions)
  assert.ok(result.interaction.hits > 0,'No visible picks')
  await page.evaluate(async () => {
    const {controller} = window.__oip
    controller.run()
    controller.setPaused(true)
    await controller.stepBy({until:2})
  })
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime >= 2-1e-6)
  await lock()
  result.step = await page.evaluate(() => {
    const {simTime,count} = window.__oip.controller.lastFrame
    return {simTime,count}
  })
  assert.ok(Math.abs(result.step.simTime-2)<1e-6)
  result.paused = await snapshot(page,label,sampleName+'-paused')
  await page.evaluate(() => window.__oip.controller.setPaused(false))
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime >= 3 && !window.__oip.assetsBusy())
  result.active = await timing(false)
  assert.ok(result.active.simRate>0,'Simulation did not advance')
  await page.evaluate(() => window.__oip.controller.stop())
  await settled(page)
  const { targets:ids, ...stats } = result.interaction
  const first = targets.get(sampleName)
  if (first) {
    result.pickDifferences = ids.filter(([source,id]) => first.get(source) !== id)
      .map(([source,id]) => ({ source, first:first.get(source), current:id }))
  } else targets.set(sampleName,new Map(ids))
  console.log(label,sampleName,JSON.stringify({...result,interaction:stats},round))
  return result
}

async function measure(reference,n) {
  const label = (reference ? 'three' : 'wgpu')+'-'+n
  const page = await browser.newPage({viewport:{width:1440,height:900},deviceScaleFactor:1,serviceWorkers:'block'})
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  await page.addInitScript(instrument)
  page.on('pageerror',e=>failures.push(e.message))
  page.on('console',m=>{ if (/error/i.test(m.type()) || /WebGL: INVALID|Error while parsing WGSL|While calling \[Device/.test(m.text())) console.log(label,m.text().slice(0,220)) })
  page.setDefaultTimeout(120000)
  const record = {label}
  results.push(record)
  try {
    const target = reference ? 'http://localhost:' + referenceServer.port + '/app/' : url
    await page.goto(target+'?scene=demo&hook'+(reference?'&referenceViewport':''),{waitUntil:'domcontentloaded'})
    await settled(page)
    record.startup = await page.evaluate(() => {
      const {view} = window.__oip
      const entries = performance.getEntriesByType('resource')
      return {ms:performance.now(),bytes:entries.reduce((n,e)=>n+e.encodedBodySize,0),
        rust: view.getStats().drawPath === 'wgpu',three:!!window.__THREE__,backend:view.getStats().backend}
    })
    console.log(label,'start',record.startup)
    assert.equal(record.startup.three,reference)
    assert.equal(record.startup.rust,!reference)
    assert.equal(record.startup.backend,'WebGPU')
    if (!poses.has('demo')) poses.set('demo',await page.evaluate(() => window.__oip.view.restingPose()))
    record.demo = await runScene(page,cdp,label,'demo',poses.get('demo'))
    if (stations) {
      const size = Math.ceil(Math.sqrt(stations))
      const tx = (size-1)*1.6, tz = (size-1)*1.2
      const pose = {px:tx+size*1.6,py:size*2.4,pz:tz+size*2.4,tx,ty:0,tz}
      const reload = async () => {
        const start = ms()
        await loadReference(page,{stations})
        await settled(page)
        return {ms:ms()-start, ...await collect(page,cdp)}
      }
      record.loads = [await reload()]
      record.line = await runScene(page,cdp,label,'line',pose)
      for (let i=0;i<3;i++) record.loads.push(await reload())
      console.log(label,'loads',JSON.stringify(record.loads,round))
    }
    assert.equal(await page.evaluate(() => !!window.__THREE__),reference)
    assert.deepEqual(failures,[])
  } finally {
    writeFileSync(join(output,'measurements.json'),JSON.stringify(results,round,2)+'\n')
    await page.close()
  }
}
try {
  for (let i=0;i<passes;i++) {
    const order = !referenceServer ? [false] : i%2 ? [true,false] : [false,true]
    for (const reference of order) await measure(reference,i)
  }
} finally {
  await browser.close()
  vite.kill('SIGTERM')
  server.close()
  referenceServer?.close()
}
