import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createProject, openProjectNamed } from './_projectMenu.mjs'
import { cleanShot } from './_shot.mjs'
import { sceneSettled } from './_settle.mjs'

async function current(page) {
  await sceneSettled(page)
  await page.evaluate(async () => {
    await window.__oip.view.whenPartsRevealed()
    await new Promise(requestAnimationFrame)
  })
  assert.equal(await page.evaluate(() => !!window.__THREE__),false)
  assert.equal(await page.evaluate(() => window.__oip.view.getStats().drawPath),'wgpu')
  assert.equal(await page.locator('canvas[data-renderer=wgpu]').count(),1)
}

export async function replay(page, shots) {
  await page.evaluate(() => {
    const {controller} = window.__oip
    controller.setPaused(true)
    controller.recording.flush()
  })
  await page.waitForFunction(() => window.__oip.store.getState().paused)
  const t = await page.evaluate(() => window.__oip.controller.lastFrame.simTime)
  await page.evaluate(() => window.__oip.controller.stepBy({steps: 3}))
  await page.waitForFunction(t => window.__oip.controller.lastFrame.simTime > t,t)
  const result = await page.evaluate(() => {
    const {controller} = window.__oip
    const r = controller.recording
    r.flush()
    r.seek(r.history.start + (r.history.end - r.history.start) * 0.25)
    return { frames: r.history.count, live: controller.lastFrame?.simTime, sample: r.preview?.frame.simTime }
  })
  assert.ok(result.frames > 2 && result.live > result.sample, JSON.stringify(result))
  await current(page)
  await cleanShot(page,join(shots,'review.png'))
  assert.equal(await page.evaluate(() => {
    const c = window.__oip.controller
    c.recording.leave()
    return c.lastFrame.simTime
  }),result.live)
  console.log('Step and review',result)
}

async function place(page, packageId, x, y, cancel = false) {
  const preview = await page.evaluate(async ({ packageId, x, y }) => {
    const { controller,store,view } = window.__oip
    const rect = document.querySelector('canvas[data-renderer=wgpu]').getBoundingClientRect()
    const cx = rect.left + x * rect.width, cy = rect.top + y * rect.height
    const before = store.getState().scene.parts
    controller.beginCatalogPlace('part',cx-60,cy-60,packageId)
    controller.catalogPlaceMove(cx,cy,true)
    await new Promise(requestAnimationFrame)
    const id = store.getState().scene.parts.find(p => !before.some(other => other.id === p.id))?.id
    return { id, cx, cy, stagedPick: view.pickPart(cx,cy), count: before.length }
  },{packageId,x,y})
  assert.ok(preview.id, 'placement did not start for '+packageId)
  assert.notEqual(preview.stagedPick,preview.id)
  const delta = await page.evaluate(({cancel,preview}) => {
    const { controller,store } = window.__oip
    if (cancel) controller.cancelCatalogPlace()
    else controller.endCatalogPlace(preview.cx,preview.cy,true)
    return store.getState().scene.parts.length - preview.count
  },{cancel,preview})
  assert.equal(delta,cancel ? 0 : 1)
  await current(page)
  return preview.id
}

function inspect(page, id) {
  return page.evaluate(id => {
    const { store, view } = window.__oip
    const part = store.getState().scene.parts.find(p => p.id === id)
    if (!part) return null
    const position = view.partWorldPosition(id)
    const p = view.worldToScreen(...position)
    return { id, position, length: part.params.segments?.[0]?.[0], speed: part.params.speed, angle: part.rotationY, p,
      pick: view.pickPart(p.x,p.y), all: view.pickPartsAt(p.x,p.y),
      band: view.partsInRect(p.x-25,p.y-25,p.x+25,p.y+25),
      hit: view.measurePoint(p.x,p.y), surface: view.surfaceAt(p.x,p.y)?.partId }
  },id)
}

async function dragHandle(page, id, kind) {
  const point = await page.evaluate(({id,kind}) => {
    const {view,store,controller} = window.__oip
    const part = store.getState().scene.parts.find(p => p.id === id)
    const center = view.worldToScreen(...controller.partGizmoCenter(part))
    for (const r of [62,80,94,105,48,30,18,9,122]) {
      for (let k=0; k<72; k++) {
        const angle = Math.PI * k / 36
        const x = Math.round(center.x + r * Math.cos(angle)), y = Math.round(center.y + r * Math.sin(angle))
        if (view.pickGizmoHandle(x,y) !== kind || view.pickResizeHandle(x,y)) continue
        const turn = kind.startsWith('rot')
        const dx = turn ? -Math.sin(angle) : Math.cos(angle)
        const dy = turn ? Math.cos(angle) : Math.sin(angle)
        return { x, y, dx: dx*40, dy: dy*40 }
      }
    }
    return null
  }, {id,kind})
  assert.ok(point,'cannot find '+kind+' handle for '+id)
  await page.mouse.move(point.x,point.y)
  await page.mouse.down()
  await page.mouse.move(point.x+point.dx,point.y+point.dy,{steps:8})
  await page.mouse.up()
  await current(page)
}

export async function author(page,shots) {
  const name = 'Rust viewport workflow'
  await createProject(page,name)
  await current(page)
  await page.evaluate(() => {
    window.__oip.view.setCameraPose({px:4,py:4,pz:6,tx:0,ty:0,tz:0},{instant:true})
  })
  const id = await place(page,'oip.belt-conveyor',0.5,0.5)
  await place(page,'oip.box',0.72,0.63,true)
  const belt = await inspect(page,id)
  console.log('Placed conveyor',belt)
  assert.ok(belt.p.visible && belt.all.includes(id) && belt.band.includes(id),JSON.stringify(belt))
  assert.equal(belt.surface,id)
  assert.ok(belt.hit)
  await page.evaluate(() => window.__oip.store.select(null))
  await current(page)
  await page.mouse.click(belt.p.x,belt.p.y)
  await page.waitForFunction(id => window.__oip.store.getState().selectedIds.includes(id),id,{timeout:5000})
  await cleanShot(page,join(shots,'gizmo.png'),{deselect:false})
  const resize = await page.evaluate(id => {
    const {view} = window.__oip
    const [x,y,z] = view.partWorldPosition(id)
    const p = view.worldToScreen(x+4,y,z)
    return { ...p, handle: view.pickResizeHandle(p.x,p.y) }
  },id)
  assert.equal(resize.handle?.belt,0,JSON.stringify(resize))
  await page.mouse.move(resize.x,resize.y)
  await page.mouse.down()
  await page.mouse.move(resize.x-70,resize.y-12,{steps:8})
  await page.mouse.up()
  await current(page)
  assert.ok((await inspect(page,id)).length < 3.9,'belt handle should resize the run')
  await page.evaluate(id => {
    const {store} = window.__oip
    store.undo()
    store.select(id)
  },id)
  await current(page)
  assert.equal((await inspect(page,id)).length,belt.length)
  await dragHandle(page,id,'x')
  const moved = await inspect(page,id)
  assert.ok(Math.abs(belt.position[0]-moved.position[0]) > 0.05,JSON.stringify({belt,moved}))
  assert.ok(Math.abs(belt.position[2]-moved.position[2]) < 0.001)
  await page.evaluate(() => window.__oip.store.undo())
  await current(page)
  assert.deepEqual((await inspect(page,id)).position,belt.position)
  await page.evaluate(() => window.__oip.store.redo())
  await current(page)
  assert.deepEqual((await inspect(page,id)).position,moved.position)
  await page.evaluate(id => window.__oip.store.select(id),id)
  await current(page)
  await dragHandle(page,id,'rotY')
  const turned = await inspect(page,id)
  assert.ok(Math.abs(turned.angle - moved.angle) > 0.03,'rotation was not applied')
  await page.evaluate(id => {
    const {store,view} = window.__oip
    const {scene} = store.getState()
    store.commit('Adjust length',{...scene,parts:scene.parts.map(p=>p.id === id ? {...p,params:{...p.params,segments:[[3.5,0]],speed:0.7}} : p)})
    view.setProjection('orthographic')
    view.setFlowArrowsVisible(true)
    view.setGridVisible(true)
    view.setRuler([0,0,0],[3.5,0,0])
  },id)
  await current(page)
  assert.equal(await page.evaluate(() => window.__oip.view.projectionMode()),'orthographic')
  assert.equal((await inspect(page,id)).length,3.5)
  await cleanShot(page,join(shots,'measure.png'),{deselect:false})
  await page.evaluate(() => {
    const {view} = window.__oip
    view.setRuler(null,null)
    view.setProjection('perspective')
    view.setGridVisible(false)
    view.setFlowArrowsVisible(false)
  })
  const box = await place(page,'oip.box',0.3,0.68)
  const item = await inspect(page,box)
  assert.equal(item.pick,box)
  assert.ok((await inspect(page,id)).all.includes(id))
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.controller.lastFrame?.simTime > 0.4 && !window.__oip.assetsBusy())
  await page.evaluate(() => window.__oip.controller.setPaused(true))
  await current(page)
  assert.equal(await page.evaluate(box => {
    const {view} = window.__oip
    const p = view.worldToScreen(...view.partWorldPosition(box))
    return view.pickBox(p.x,p.y)?.partId
  },box),box)
  await page.evaluate(() => window.__oip.controller.stop())
  await current(page)
  await createProject(page,'Second empty project')
  await current(page)
  assert.equal(await inspect(page,id),null)
  await openProjectNamed(page,name)
  await current(page)
  const restored = await inspect(page,id)
  assert.equal(restored.length,3.5)
  assert.equal(restored.speed,0.7)
  assert.deepEqual(restored.position,turned.position)
  assert.equal(restored.angle,turned.angle)
  assert.ok(await inspect(page,box))
  console.log('Project creation, placement, pick, handles, edits, cargo and reopen passed')
}
