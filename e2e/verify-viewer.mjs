// Run after building the viewer. Use the same file on disk and in a cross-origin frame.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { chromium } from 'playwright'
import sharp from 'sharp'

const file = new URL('../dist-viewer/palletizer.html', import.meta.url)
const html = readFileSync(file)
const servers = []
async function serve(body) {
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end(body)
  })
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}/`
}

// Compare scene pixels only. The transport bar changes even when the renderer is stuck.
async function pixels(canvas, area) {
  const image = sharp(await canvas.screenshot())
  if (area) image.extract(area)
  return image.removeAlpha().raw().toBuffer()
}
function difference(a, b) {
  assert.equal(a.length, b.length)
  let changed = 0
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 16) changed++
  return changed / a.length
}

// The Chromium channel exercises the same GPU backend as a desktop browser.
const browser = await chromium.launch({ headless: true, channel: 'chromium' })
try {
  const viewer = await serve(html)
  const host = await serve(readFileSync(new URL('embed.html', file), 'utf8').replace('./palletizer.html', viewer))
  const page = await browser.newPage({ viewport: { width: 1360, height: 800 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('worker', worker => errors.push('Unexpected worker ' + worker.url().slice(0, 100)))
  await page.routeWebSocket('**/*', ws => { errors.push('Unexpected socket ' + ws.url()); return ws.close() })
  await page.route('**/*', route => {
    const req = route.request()
    if (/^(data|blob):/.test(req.url()) || (req.isNavigationRequest() && [file.href, host, viewer].includes(req.url().split('#')[0]))) return route.continue()
    errors.push('Unexpected request ' + req.url().slice(0, 150))
    return route.abort()
  })
  const ready = async frame => {
    await frame.locator('body[data-ready="true"]').waitFor({ timeout: 90000 })
    assert.equal(await frame.evaluate(() => '__oip' in window), false)
    assert.deepEqual(errors, [])
  }
  await page.goto(file.href)
  await ready(page)
  const canvas = page.locator('#scene')
  const play = page.locator('#play')
  const timeline = page.locator('#timeline')
  const seconds = async () => Number(await timeline.inputValue())
  const hz = 60
  const atFrame = async index => {
    const actual = await seconds()
    // The slider rounds to milliseconds, even at exact frame boundaries.
    assert.ok(Math.abs(actual - index / hz) <= .00051, `Expected frame ${index} at ${index / hz} s, saw ${actual} s`)
  }
  assert.match(await page.locator('#recording').textContent(), /60 fps/)
  assert.equal(await play.getAttribute('aria-label'), 'Play')
  assert.equal(await seconds(), 0)
  const start = await pixels(canvas)
  await timeline.fill('3')
  assert.equal(await seconds(), 3)
  const moving = await pixels(canvas)
  const motion = difference(start, moving)
  assert.ok(motion > 0.001, 'Seeking must move the machinery')
  await timeline.evaluate(input => input.blur())
  await page.screenshot({ path: 'e2e/out/viewer/desktop.png' })

  // During the first transfer, isolate the arm above the conveyors. Scrolling
  // belt textures alone would also change a full-scene screenshot between samples.
  const arm = () => pixels(canvas, { left: 744, top: 232, width: 194, height: 120 })
  const before = await arm()
  await timeline.fill('3.008')
  const middle = await arm()
  await timeline.fill('3.012')
  await page.locator('#forward').click()
  await atFrame(3 * hz + 1)
  const after = await arm()
  const change = Math.min(difference(before, middle), difference(middle, after), difference(before, after))
  assert.ok(change > .0002, `The arm must move between recorded poses (smallest change ${change})`)
  await timeline.fill('3.008')
  assert.ok(difference(middle, await arm()) < change / 10, 'Reverse seek must restore the interpolated pose')
  await page.locator('#back').click()
  await atFrame(3 * hz)
  assert.ok(difference(before, await arm()) < change / 10, 'Previous frame must restore the exact pose')
  await timeline.fill('0')
  assert.ok(difference(start, await pixels(canvas)) < motion / 10, 'Backward seek must restore the first frame')

  const end = Number(await timeline.getAttribute('max'))
  await timeline.fill(String(end))
  await play.click()
  await page.waitForFunction(max => {
    const time = document.querySelector('#timeline').valueAsNumber
    return time > 0 && time < max / 2
  }, end)
  assert.equal(await play.getAttribute('aria-label'), 'Pause')
  await play.click()
  const paused = await seconds()
  await pixels(canvas)
  assert.equal(await seconds(), paused)
  await timeline.fill('3')
  assert.ok(difference(moving, await pixels(canvas)) < motion / 10, 'Restart must reproduce the same pose')

  const { x, y, width, height } = await canvas.boundingBox()
  const resetCamera = page.locator('#reset')
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + width * .65, y + height * .54, { steps: 5 })
  await page.mouse.up()
  assert.ok(difference(moving, await pixels(canvas)) > .05, 'Orbit must change the camera')
  await page.locator('#top').click()
  assert.equal(await page.locator('#top').getAttribute('aria-pressed'), 'true')
  const overhead = await pixels(canvas)
  assert.ok(difference(moving, overhead) > .1, 'Top view must frame the whole line')
  await page.mouse.move(x + width * .65, y + height * .54)
  await page.mouse.down({ button: 'right' })
  await page.mouse.move(x + width / 2, y + height / 2, { steps: 2 })
  await page.mouse.up({ button: 'right' })
  const panned = await pixels(canvas)
  assert.ok(difference(overhead, panned) > .01, 'Right drag must pan the overhead view')
  await page.mouse.wheel(0, -300)
  assert.ok(difference(panned, await pixels(canvas)) > .01, 'Scrolling must zoom')
  await resetCamera.click()
  const reset = await pixels(canvas)
  assert.ok(difference(moving, reset) < .001, 'Reset must restore the opening camera')
  const selection = page.locator('#selection')
  assert.ok(await selection.isHidden())
  // Target the infeed and row conveyors. A passing case can obscure the bed.
  for (const [offset, v] of [[.093,.772], [.184,.677], [.261,.596], [.03,.619], [-.025,.481]]) {
    await page.mouse.click(x + width / 2 + height * offset, y + height * v)
    if (await selection.isVisible() && /infeed|bed|row former|conveyor|eye/i.test(await selection.innerText())) break
  }
  await selection.waitFor()
  const part = await page.locator('#part-id').innerText()
  assert.ok(part.trim())
  assert.ok(difference(reset, await pixels(canvas)) > 0, 'Picking must visibly select a part')
  await page.locator('#clear').click()
  assert.ok(await selection.isHidden())
  await page.locator('#events').selectOption('pick')
  const pick = await seconds()
  await page.locator('#events').selectOption('place')
  const place = await seconds()
  assert.ok(pick > 1 && pick < 2 && place > 2 && place < 3, `Expected the first arm transfer, saw ${pick} and ${place} s`)
  const next = Math.ceil(place * hz)
  await page.locator('#forward').click()
  await atFrame(next)
  await page.locator('#back').click()
  await atFrame(next - 1)

  await page.goto(host)
  const child = page.frame({ url: viewer + '#selection' })
  assert.ok(child)
  await ready(child)
  await child.locator('#timeline').fill('3')
  assert.equal(Number(await child.locator('#timeline').inputValue()), 3)
  const box = await child.locator('#scene').boundingBox()
  await page.mouse.click(box.x + box.width / 2 + box.height * .093, box.y + box.height * .772)
  await child.locator('#selection').waitFor()
  const selected = await child.locator('#part-id').textContent()
  await page.waitForFunction(id => document.querySelector('#selection').textContent.includes(id), selected)
  await page.screenshot({ path: 'e2e/out/viewer/iframe.png' })
  await child.locator('#fullscreen').click()
  await child.waitForFunction(() => !!document.fullscreenElement)
  await child.locator('#fullscreen').click()
  await child.waitForFunction(() => !document.fullscreenElement)
  await page.setViewportSize({ width: 390, height: 680 })
  await child.waitForFunction(() => {
    const canvas = document.querySelector('#scene')
    return window.innerWidth <= 390 && canvas.width === canvas.clientWidth && canvas.height === canvas.clientHeight
  })
  assert.ok(await child.evaluate(() => document.body.scrollWidth <= window.innerWidth))
  await child.locator('#clear').click()
  const narrow = await pixels(child.locator('#scene'))
  const background = Buffer.alloc(narrow.length, narrow.subarray(0, 3))
  assert.ok(difference(narrow, background) > .1, 'A paused scene must remain visible on resize')
  await page.screenshot({ path: 'e2e/out/viewer/narrow.png' })
  assert.deepEqual(errors, [])
  console.log('PASS viewer interpolation, seeking, orbit, selection, iframe and fullscreen', { part, motion, change, pick, place })
} finally {
  await browser.close()
  for (const server of servers) server.close()
}
