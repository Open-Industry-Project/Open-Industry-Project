// The desktop window turns what Windows sends into events of the editor page. Post real window messages to an offscreen
// editor and read what the page saw: keys, text, the mouse, cursors, wheels, tooltips, lists, the eyedropper, drags, the
// pointer lock, fullscreen, links, a panel of its own, downloads, a folder to import, shortcuts, focus and minimizing.
// `node e2e/verify-native-input.mjs <words>` runs the checks whose name holds those words.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { nativeExe as exe } from '../scripts/lib/nativePaths.mjs'
import { barePage, clientShot, openNative } from './_native-window.mjs'
import { spawnedPids } from './_procs.mjs'
import { startServer } from './_server.mjs'
import { clickAt, nativeInput, tap } from './probes/native-input.mjs'

const root = resolve(process.env.OIP_NATIVE_RESULTS ?? 'e2e/out/native-input')
const only = process.argv[2] ?? ''
const failed = []

/** Cover the editor with a page of plain elements and log what reaches them. Runs in the page. */
function cover() {
  const root = document.createElement('div')
  root.id = 'probe'
  root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;color:#000'
  const add = (tag, id, left, top, width, height, rest = {}) => {
    const node = Object.assign(document.createElement(tag), { id, ...rest })
    node.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;background:#dde`
    root.append(node)
    return node
  }
  add('textarea', 'text', 20, 20, 300, 60)
  add('div', 'pad', 20, 100, 300, 200, { tabIndex: 0 })
  add('div', 'tipped', 20, 320, 120, 40, { title: 'First line\nSecond line' })
  add('div', 'item', 400, 100, 120, 40, { draggable: true, textContent: 'Drag me' })
  add('div', 'zone', 600, 100, 200, 200)
  const list = add('div', 'list', 400, 320, 200, 200)
  list.style.overflow = 'auto'
  list.append(Object.assign(document.createElement('div'), { style: 'width:4000px;height:4000px' }))
  list.firstChild.append(Object.assign(document.createElement('input'),
    { id: 'tick', type: 'checkbox', style: 'position:absolute;left:10px;top:10px;width:60px;height:60px;margin:0' }))
  add('a', 'file', 20, 400, 100, 30, { download: 'probe.txt', textContent: 'file',
    href: URL.createObjectURL(new Blob(['from the editor'], { type: 'text/plain' })) })
  add('a', 'link', 140, 400, 100, 30, { target: '_blank', textContent: 'link', href: 'https://example.org/guide' })
  add('div', 'grab', 20, 460, 60, 30).style.cursor = 'grab'
  add('div', 'hidden', 100, 460, 60, 30).style.cursor = 'none'
  add('input', 'name', 200, 460, 120, 30).setAttribute('list', 'names')
  root.insertAdjacentHTML('beforeend', '<datalist id="names"><option>Alpha</option><option>Beta</option>' +
    '<option value="Gamma">the third alpha</option></datalist>')
  // Every row has one colour, and there is no room for them below.
  add('select', 'choice', 860, innerHeight - 60, 120, 24).innerHTML =
    [...Array(12).keys()].map(i => `<option style="background:#0a0;color:#0a0">${i}</option>`).join('')
  document.body.append(root)
  const probe = window.probe = { events: [], over: 0 }
  const keep = ['type', 'key', 'code', 'keyCode', 'location', 'repeat', 'ctrlKey', 'shiftKey', 'altKey', 'button', 'buttons',
    'detail', 'clientX', 'clientY', 'movementX', 'movementY', 'deltaX', 'deltaY', 'pointerType', 'data']
  const log = e => {
    const entry = { target: e.target.id || e.target.parentNode?.id }
    for (const name of keep) if (e[name] !== undefined) entry[name] = e[name]
    if (e.dataTransfer) entry.effect = e.dataTransfer.dropEffect
    probe.events.push(entry)
  }
  for (const name of ['keydown', 'keypress', 'keyup', 'input', 'pointermove', 'pointerdown', 'pointerup', 'click', 'dblclick',
    'contextmenu', 'wheel', 'dragstart', 'dragend', 'drop']) root.addEventListener(name, log)
  root.addEventListener('contextmenu', e => e.preventDefault())
  root.querySelector('#item').addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'cargo'))
  const zone = root.querySelector('#zone')
  zone.addEventListener('dragover', e => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    probe.over++
  })
  zone.addEventListener('drop', e => {
    e.preventDefault()
    probe.dropped = e.dataTransfer.getData('text/plain')
  })
}

/** A robot of two links, the second one drawn by a mesh in a folder below. */
function writeRobot(dir) {
  const mesh = Buffer.alloc(84 + 50)
  mesh.writeUInt32LE(1, 80)
  ;[0, 0, 1, 0, 0, 0, 0.2, 0, 0, 0, 0.2, 0].forEach((n, i) => mesh.writeFloatLE(n, 84 + i * 4))
  mkdirSync(join(dir, 'meshes'), { recursive: true })
  writeFileSync(join(dir, 'meshes/flap.stl'), mesh)
  writeFileSync(join(dir, 'flapper.urdf'), `<robot name="flapper">
    <link name="base"><visual><geometry><box size="0.2 0.2 0.1"/></geometry></visual></link>
    <link name="flap"><visual><geometry><mesh filename="meshes/flap.stl"/></geometry></visual></link>
    <joint name="hinge" type="revolute"><parent link="base"/><child link="flap"/><axis xyz="0 0 1"/>
      <limit lower="-1" upper="1" effort="1" velocity="1"/></joint></robot>`)
}

async function run(scale) {
  const dir = join(root, String(scale))
  mkdirSync(dir, { recursive: true })
  writeRobot(join(dir, 'import'))
  for (const name of ['downloads', 'link.txt', 'asked.txt']) rmSync(join(dir, name), { recursive: true, force: true })
  const { browser, page, child, endpoint } = await openNative({ dir, size: { width: 1440, height: 900 }, exe, scale })
  const input = nativeInput(child)
  let bare
  const evaluate = (f, ...args) => (bare ?? page).evaluate(`(${f})(...${JSON.stringify(args)})`)
  const until = async (f, ...args) => {
    const end = performance.now() + 5000
    for (;;) {
      const value = await evaluate(f, ...args)
      if (value) return value
      if (performance.now() > end) return null
      await delay(20)
    }
  }
  const clear = () => evaluate(() => { window.probe.events.length = window.probe.over = 0 })
  const check = async (name, test) => {
    if (!name.includes(only)) return
    await clear()
    try {
      await test()
      console.log('PASS', scale + 'x', name)
    } catch (error) {
      failed.push(scale + 'x ' + name)
      console.error('FAIL', scale + 'x', name + ':', error.message)
      console.error('  saw', JSON.stringify(await evaluate(() => window.probe.events.slice(-12))))
    }
  }
  const seen = type => evaluate(type => window.probe.events.filter(e => e.type === type), type)
  const saw = async (type, want = {}) => {
    const event = await until((type, want) => window.probe.events.find(e => e.type === type &&
      Object.entries(want).every(([key, value]) => e[key] === value)), type, want)
    if (!event) throw Error('No ' + type + ' ' + JSON.stringify(want))
    return event
  }
  /** A spot in an element, in physical client pixels. */
  const at = (id, x = 0.5, y = 0.5) => evaluate((id, x, y) => {
    const r = document.getElementById(id).getBoundingClientRect()
    return { x: Math.round((r.x + r.width * x) * devicePixelRatio), y: Math.round((r.y + r.height * y) * devicePixelRatio) }
  }, id, x, y)
  const write = text => evaluate(text => { document.getElementById('text').value = text }, text)
  const typed = async want => {
    if (await until(want => document.getElementById('text').value === want, want)) return
    throw Error('The text is ' + JSON.stringify(await evaluate(() => document.getElementById('text').value)))
  }
  /** Do something in the page on the next click, as a person who pressed a button there. */
  const onClick = async f => {
    await evaluate(`() => document.getElementById('pad').addEventListener('click', ${f}, { once: true })`)
    await input.send(clickAt(await at('pad')))
  }
  const appears = async path => {
    for (let i = 0; i < 100 && !existsSync(path); i++) await delay(50)
    return readFileSync(path, 'utf8')
  }
  const ctrl = { name: 'hold', keys: [0x11, 0xa2] }, shift = { name: 'hold', keys: [0x10, 0xa0] }, letGo = { name: 'hold' }

  try {
    await page.waitForFunction(() => window.__oip?.view && !window.__oip.assetsBusy(), null, { timeout: 120000 })
    await evaluate(cover)
    await input.send(clickAt(await at('text')))
    await saw('click', { target: 'text' })

    await check('text and key codes', async () => {
      // a, 7 above the letters, 5 and + on the keypad, Enter and Backspace.
      await input.send(tap(0x41), tap(0x37), tap(0x65), tap(0x6b), tap(0x0d), tap(0x41), tap(0x08))
      await saw('keyup', { code: 'Backspace' })
      const keys = (await seen('keydown')).map(e => [e.code, e.key, e.keyCode, e.location])
      assert.deepEqual(keys, [['KeyA', 'a', 65, 0], ['Digit7', '7', 55, 0], ['Numpad5', '5', 101, 3], ['NumpadAdd', '+', 107, 3],
        ['Enter', 'Enter', 13, 0], ['KeyA', 'a', 65, 0], ['Backspace', 'Backspace', 8, 0]])
      await typed('a75+\n')
    })
    await check('arrows and Delete edit the text', async () => {
      await write('xyz')
      await input.send(tap(0x24), tap(0x42), tap(0x27), tap(0x2e))
      await saw('keyup', { code: 'Delete' })
      assert.deepEqual((await seen('keydown')).map(e => [e.code, e.keyCode, e.location]),
        [['Home', 36, 0], ['KeyB', 66, 0], ['ArrowRight', 39, 0], ['Delete', 46, 0]])
      await typed('bxz')
    })
    await check('a shortcut types nothing', async () => {
      await write('some text')
      await input.send(ctrl, tap(0x41), letGo)
      const key = await saw('keydown', { code: 'KeyA' })
      assert.ok(key.ctrlKey && key.key === 'a', 'Ctrl did not reach the page')
      await saw('keyup', { code: 'KeyA' })
      assert.equal((await seen('keypress')).length, 0)
      assert.deepEqual(await evaluate(() => {
        const { value, selectionStart, selectionEnd } = document.getElementById('text')
        return [value, selectionEnd - selectionStart]
      }), ['some text', 9])
    })
    await check('shifted text and a character from Alt and the keypad', async () => {
      await write('')
      await input.send(shift, tap(0x51), letGo)
      const key = await saw('keydown', { code: 'KeyQ' })
      assert.ok(key.shiftKey && key.key === 'Q')
      await input.send({ name: 'keyUp', value: 0x12 }, { name: 'char', value: 0xe9 })
      await typed('Q\u00e9')
    })
    await check('mouse buttons, positions and a double click', async () => {
      const pad = await at('pad')
      await input.send({ name: 'move', ...await at('zone') }, clickAt(pad))
      const move = await saw('pointermove', { target: 'pad' })
      const ratio = await evaluate(() => devicePixelRatio)
      assert.ok(Math.abs(ratio - scale) < 1e-6, 'Wrong scale ' + ratio)
      assert.ok(Math.abs(move.clientX - pad.x / scale) < 0.01 && Math.abs(move.clientY - pad.y / scale) < 0.01,
        'The page got ' + move.clientX + ', not ' + pad.x / scale)
      assert.equal(move.pointerType, 'mouse')
      await input.send(['down', 'up'].map(name => ({ name, ...pad })))
      await saw('dblclick', { target: 'pad', detail: 2 })
      await input.send(['rightDown', 'rightUp'].map(name => ({ name, ...pad })))
      await saw('contextmenu', { target: 'pad', button: 2 })
      await input.send(['middleDown', 'middleUp', 'backDown', 'backUp'].map(name => ({ name, ...pad })))
      await saw('pointerup', { button: 1 })
      assert.equal((await saw('pointerdown', { button: 3 })).buttons, 8)
    })
    await check('cursors', async () => {
      for (const [id, want] of [['text', 'text'], ['link', 'pointer'], ['grab', 'other'], ['hidden', 'none'], ['zone', 'arrow']]) {
        await input.send({ name: 'move', ...await at(id) })
        let now
        for (let i = 0; i < 100 && now !== want; i++) now = await input.send([])
        assert.equal(now, want, 'Over ' + id)
        // Windows asks again on every move. winit would answer with its own arrow.
        assert.equal(await input.send({ name: 'setCursor' }), want, 'Asked again over ' + id)
      }
    })
    await check('a wheel scrolls, and with Ctrl it does not', async () => {
      const list = await at('list')
      await input.send({ name: 'move', ...list }, { name: 'wheel', ...list, value: -120 })
      const wheel = await saw('wheel', { target: 'list', ctrlKey: false })
      assert.ok(wheel.deltaY > 20, 'One notch gave ' + wheel.deltaY)
      assert.ok(await until(() => document.getElementById('list').scrollTop > 20), 'Nothing scrolled')
      // A touchpad turns a small part of a notch at a time. Chromium can put several together.
      await clear()
      await input.send(...Array(10).fill({ name: 'wheel', ...list, value: -7 }))
      await delay(400)
      const turned = (await seen('wheel')).reduce((sum, e) => sum + e.deltaY, 0)
      assert.ok(Math.abs(turned - wheel.deltaY * 70 / 120) < 0.1, 'Ten small turns gave ' + turned)
      const view = () => evaluate(() => [devicePixelRatio, innerWidth, visualViewport.scale, document.getElementById('list').scrollTop])
      const before = await view()
      await input.send(ctrl, { name: 'wheel', ...list, value: -120 }, letGo)
      assert.ok((await saw('wheel', { ctrlKey: true })).deltaY > 0)
      await clear()
      await input.send({ name: 'pinch', ...list, value: 240 })
      assert.ok((await saw('wheel', { ctrlKey: true })).deltaY < 0)
      await delay(400)
      assert.deepEqual(await view(), before, 'The wheel zoomed the whole page or scrolled')
      // A wheel can also go sideways, and after a pinch that is no pinch any more.
      for (const steps of [[{ name: 'tilt', ...list, value: 120 }], [shift, { name: 'wheel', ...list, value: -120 }, letGo]]) {
        await clear()
        await evaluate(() => { document.getElementById('list').scrollLeft = 0 })
        await input.send(steps)
        await saw('wheel', { ctrlKey: false })
        assert.ok(await until(() => document.getElementById('list').scrollLeft > 20), 'Nothing scrolled sideways after ' + steps[0].name)
        // Chromium shows no tooltip while a list still glides.
        await delay(600)
      }
    })
    await check('a tooltip', async () => {
      await input.send({ name: 'move', ...await at('tipped', 0.3) })
      const tip = page.locator('[data-oip-tip]')
      await tip.waitFor({ timeout: 5000 })
      assert.equal(await tip.textContent(), 'First line\nSecond line')
      await page.screenshot({ path: join(dir, 'tooltip.png'), clip: { x: 0, y: 300, width: 400, height: 140 } })
      await input.send({ name: 'move', ...await at('zone') })
      await tip.waitFor({ state: 'detached', timeout: 5000 })
    })
    await check('a list low in the window', async () => {
      const choice = await at('choice', 0.2)
      await input.send(clickAt(choice))
      const path = join(dir, 'list.png')
      const green = async () => {
        clientShot(child, path)
        const { data, info } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true })
        const rows = []
        for (let y = 0; y < info.height; y++) {
          const i = 3 * (y * info.width + choice.x)
          if (data[i] < 20 && Math.abs(data[i + 1] - 170) < 20 && data[i + 2] < 20) rows.push(y)
        }
        return rows
      }
      let rows = []
      for (let i = 0; i < 5 && !rows.length; i++) rows = await green()
      // One of the twelve is marked in another colour.
      assert.ok(rows.length > 11 * 12 * scale && rows.at(-1) < choice.y, 'The window shows ' + rows.length + ' rows of the list')
      await input.send(clickAt({ x: choice.x, y: rows.at(-1) - 3 }))
      assert.ok(await until(() => document.getElementById('choice').value === '11'), 'The last choice was not taken')
      assert.equal((await green()).length, 0, 'The list stayed open')
    })
    await check('the suggestions of a field', async () => {
      const rows = page.locator('[data-oip-list] > div')
      const value = () => evaluate(() => document.getElementById('name').value)
      await input.send(clickAt(await at('name')))
      await rows.nth(2).waitFor({ timeout: 5000 })
      await input.send(tap(0x41), tap(0x4c))
      await page.waitForFunction(() => document.querySelectorAll('[data-oip-list] > div').length === 2, null, { timeout: 5000 })
      assert.deepEqual(await rows.allTextContents(), ['Alpha', 'Gammathe third alpha'])
      await page.screenshot({ path: join(dir, 'suggestions.png'), clip: { x: 180, y: 440, width: 300, height: 160 } })
      // Escape only closes the list. The page hears of the next one.
      await input.send(tap(0x1b))
      await rows.first().waitFor({ state: 'detached', timeout: 5000 })
      assert.equal((await seen('keydown')).filter(e => e.key === 'Escape').length, 0)
      await input.send(tap(0x1b))
      await saw('keydown', { key: 'Escape' })
      await input.send(tap(0x28))
      await rows.first().waitFor({ timeout: 5000 })
      await clear()
      await input.send(tap(0x28), tap(0x28), tap(0x0d))
      await saw('input', { target: 'name' })
      assert.equal(await value(), 'Gamma')
      assert.equal((await seen('keydown')).length, 0, 'The page saw the keys of the list')
      // The mouse picks too, and the field keeps the focus.
      await evaluate(() => { document.getElementById('name').value = '' })
      await input.send(clickAt(await at('name')))
      await rows.nth(1).waitFor({ timeout: 5000 })
      const spot = await evaluate(() => {
        const r = document.querySelectorAll('[data-oip-list] > div')[1].getBoundingClientRect()
        return { x: Math.round((r.x + 20) * devicePixelRatio), y: Math.round((r.y + r.height / 2) * devicePixelRatio) }
      })
      await clear()
      await input.send(clickAt(spot))
      await saw('input', { target: 'name' })
      assert.deepEqual([await value(), await evaluate(() => document.activeElement.id)], ['Beta', 'name'])
      assert.equal(await rows.count(), 0)
      assert.equal((await seen('pointerdown')).length, 0, 'The page saw the click into the list')
    })
    await check('the eyedropper', async () => {
      const open = () => onClick(() => new window.EyeDropper().open()
        .then(result => result.sRGBHex, error => error.name).then(result => { window.probe.colour = result }))
      const picked = () => until(() => {
        const { colour } = window.probe
        delete window.probe.colour
        return colour
      })
      const sheet = page.locator('[data-oip-eye]')
      await open()
      await sheet.waitFor({ timeout: 5000 })
      await clear()
      await input.send(clickAt(await at('zone')))
      assert.equal(await picked(), '#ddddee')
      assert.equal((await evaluate(() => window.probe.events)).filter(e => e.type !== 'pointermove').length, 0, 'The page saw the click')
      await open()
      await sheet.waitFor({ timeout: 5000 })
      await clear()
      await input.send(tap(0x1b))
      assert.equal(await picked(), 'AbortError')
      assert.equal((await seen('keydown')).length, 0, 'The page saw the Escape')
    })
    await check('a drag inside the page', async () => {
      const [item, zone] = [await at('item'), await at('zone')]
      const start = async () => {
        await clear()
        await input.send({ name: 'move', ...item }, { name: 'down', ...item }, { name: 'move', x: item.x + 12, y: item.y + 3 })
        await saw('dragstart')
        await page.locator('img[popover]').waitFor({ state: 'attached', timeout: 5000 })
        await input.send({ name: 'move', x: zone.x - 10, y: zone.y }, { name: 'move', ...zone })
        assert.ok(await until(() => window.probe.over > 0), 'The drag did not reach the zone')
      }
      await start()
      await delay(150)
      await page.screenshot({ path: join(dir, 'drag.png') })
      assert.equal(await input.send({ name: 'setCursor' }), 'arrow')
      await input.send({ name: 'up', ...zone })
      assert.equal((await saw('drop')).target, 'zone')
      assert.equal((await saw('dragend')).effect, 'copy')
      assert.equal(await evaluate(() => window.probe.dropped), 'cargo')
      assert.equal(await page.locator('img[popover]').count(), 0)
      // Escape cancels, over a place that would take it.
      await start()
      await input.send(tap(0x1b))
      assert.equal((await saw('dragend')).effect, 'none')
      await input.send({ name: 'up', ...zone })
      await delay(150)
      assert.equal((await seen('drop')).length, 0, 'A cancelled drag dropped')
      // Out of the window, where nothing takes it.
      await start()
      await input.send({ name: 'move', x: -40, y: zone.y }, { name: 'move', x: 5000, y: 5000 })
      assert.equal(await input.send({ name: 'setCursor' }), 'no-drop')
      await input.send({ name: 'up', x: 5000, y: 5000 })
      assert.equal((await saw('dragend')).effect, 'none')
      await input.send(clickAt(await at('pad')))
      await saw('click', { target: 'pad' })
    })
    await check('the pointer lock', async () => {
      // The pointer rests over a control that clicks and scrolls.
      await evaluate(() => { document.getElementById('list').scrollTo(0, 0) })
      const rest = await at('tick')
      await input.send({ name: 'move', ...rest })
      await saw('pointermove', { target: 'tick' })
      assert.ok(await page.evaluate(async () => {
        const pad = document.getElementById('pad')
        await pad.requestPointerLock()
        window.probe.events.length = 0
        return document.pointerLockElement === pad
      }), 'No lock')
      // At a fractional scale a step is no whole number of page pixels. The rest has to come with a later one.
      for (let i = 1; i <= 8; i++) await input.send({ name: 'move', x: rest.x + i * 3, y: rest.y - i })
      assert.equal(await input.send({ name: 'setCursor' }), 'none')
      await delay(200)
      const moves = await seen('pointermove')
      assert.ok(moves.length && moves.every(e => e.target === 'pad'), 'Moves went to ' + [...new Set(moves.map(e => e.target))])
      assert.ok(moves.every(e => e.clientX === moves[0].clientX), 'The held pointer moved')
      const sum = key => moves.reduce((all, e) => all + e[key], 0)
      assert.ok(Math.abs(sum('movementX') - 24 / scale) <= 1 && Math.abs(sum('movementY') + 8 / scale) <= 1,
        'Moved by ' + sum('movementX') + ', ' + sum('movementY'))
      const here = { x: rest.x + 24, y: rest.y - 8 }
      await input.send({ name: 'down', ...here }, { name: 'up', ...here }, { name: 'wheel', ...here, value: -120 })
      assert.equal((await saw('click')).target, 'pad')
      assert.equal((await saw('wheel')).target, 'pad')
      await delay(200)
      assert.deepEqual(await evaluate(() => [document.getElementById('tick').checked, document.getElementById('list').scrollTop]),
        [false, 0], 'The control under the held pointer acted')
      await evaluate(() => document.getElementById('pad').focus())
      await input.send(tap(0x1b))
      assert.ok(await until(() => document.pointerLockElement === null), 'Escape kept the lock')
      assert.equal((await seen('keydown')).length, 0, 'The page saw the Escape that ended the lock')
      await input.send({ name: 'move', ...rest }, { name: 'move', x: rest.x + 8, y: rest.y })
      await saw('pointermove', { target: 'tick' })
    })
    await check('fullscreen and Escape', async () => {
      await onClick(() => void document.documentElement.requestFullscreen())
      assert.ok(await until(() => !!document.fullscreenElement), 'No fullscreen')
      await input.send(tap(0x1b))
      assert.ok(await until(() => !document.fullscreenElement), 'Escape kept it')
    })
    await check('a link to the web', async () => {
      const link = await at('link'), path = join(dir, 'link.txt')
      await evaluate(() => addEventListener('beforeunload', () => { window.probe.left = true }))
      const middle = ['middleDown', 'middleUp'].map(name => ({ name, ...link }))
      for (const steps of [clickAt(link), [ctrl, ...clickAt(link), letGo], middle]) {
        rmSync(path, { force: true })
        await input.send(steps)
        assert.equal(await appears(path), 'https://example.org/guide')
      }
      assert.ok(!await evaluate(() => window.probe.left), 'The editor began to leave')
    })
    await check('the clipboard permission', async () => {
      // The text itself stays in the page and is dropped there.
      await onClick(() => navigator.clipboard.readText().then(() => 'read', e => e.name).then(result => { window.probe.clipboard = result }))
      const result = await until(() => window.probe.clipboard)
      assert.ok(result && result !== 'NotAllowedError', 'Reading the clipboard gave ' + result)
    })
    await check('the screen and the window around the page', async () => {
      const place = await evaluate(() => ({ x: screenX, outer: [outerWidth, outerHeight], inner: [innerWidth, innerHeight],
        screen: [screen.width, screen.height] }))
      assert.ok(Math.abs(place.x + 18000 / scale) < 40, 'The window is at ' + place.x)
      assert.deepEqual(place.outer, place.inner)
      assert.notDeepEqual(place.screen, place.inner, 'The page takes its window for the screen')
    })
    // Playwright would also hold a new panel until it has a debugger.
    await browser.close()
    bare = await barePage(endpoint)
    await check('a panel in a window of its own', async () => {
      await onClick(() => {
        const panel = window.probe.panel = window.open('', 'oip-popout-probe', 'popup=yes,width=420,height=300')
        const box = 'position:absolute;left:10px;width:200px;height:60px;background:#dde;'
        panel.document.body.style.cssText = 'margin:0;background:#fff'
        panel.document.body.innerHTML = `<textarea id="note" style="${box}top:10px"></textarea>` +
          `<div title="In the panel" style="${box}top:100px"></div>`
        const { events } = window.probe
        for (const type of ['pointerdown', 'keydown', 'input', 'focus', 'blur']) {
          panel.addEventListener(type, e => events.push({ target: 'panel ' + (e.target.id ?? ''), type, key: e.key }), true)
        }
      })
      assert.ok(await until(() => window.probe.panel?.innerWidth === 420 && window.probe.panel.innerHeight === 300), 'No panel of that size')
      const spot = (x, y) => ({ x: Math.round(x * scale), y: Math.round(y * scale) })
      let open
      for (let i = 0; i < 100 && !open; i++) open = await input.send({ name: 'move', ...spot(100, 40), panel: true }).then(() => true, () => delay(50))
      await input.send(clickAt(spot(100, 40), true))
      // The thread of the window is busy while it opens. A key that waits in its queue loses its character.
      assert.ok(await until(() => window.probe.panel.document.activeElement?.id === 'note'), 'The panel got no click')
      await input.send(tap(0x48, true), tap(0x49, true))
      assert.ok(await until(() => window.probe.panel.document.getElementById('note').value === 'hi'), 'The panel got no text')
      const path = join(dir, 'panel.png')
      clientShot(child, path, { panel: true })
      const { data, info } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      const pixel = ({ x, y }) => [...data.subarray(3 * (y * info.width + x), 3 * (y * info.width + x) + 3)]
      assert.deepEqual([info.width, info.height], [420 * scale, 300 * scale])
      assert.deepEqual([pixel(spot(150, 130)), pixel(spot(300, 250))], [[221, 221, 238], [255, 255, 255]], 'The window does not show the panel')
      await input.send({ name: 'move', ...spot(60, 130), panel: true })
      assert.ok(await until(() => window.probe.panel.document.querySelector('[data-oip-tip]')?.textContent === 'In the panel'), 'No tooltip')
      assert.deepEqual(await evaluate(() => Object.getOwnPropertyNames(window.probe.panel).filter(name => /oip/i.test(name))),
        ['__oipPage'], 'A panel can reach the host')
      await input.send({ name: 'close', panel: true })
      assert.ok(await until(() => window.probe.panel.closed), 'The panel stayed open')
      await clear()
      await input.send(clickAt(await at('pad')))
      await saw('click', { target: 'pad' })
    })
    await check('the focus, and a lock that ends with it', async () => {
      await input.send({ name: 'focus' }, clickAt(await at('pad')))
      assert.ok(await until(() => document.hasFocus()), 'The page has no focus')
      const lock = () => document.getElementById('pad').requestPointerLock().then(() => document.pointerLockElement?.id, e => e.name)
      assert.equal(await evaluate(lock), 'pad')
      await input.send({ name: 'blur' })
      assert.ok(await until(() => !document.hasFocus() && !document.pointerLockElement), 'The lock outlived the focus')
      assert.equal(await evaluate(lock), 'NotAllowedError')
      await input.send({ name: 'focus' })
      assert.ok(await until(() => document.hasFocus()), 'The focus did not come back')
    })
    await check('questions of the page', async () => {
      // Out of sight the app agrees to everything.
      for (const [f, text, answer] of [[() => confirm('Replace it?\nIt has 3 parts.'), 'Replace it?\nIt has 3 parts.', true],
        [() => alert('Not saved'), 'Not saved', undefined]]) {
        assert.equal(await evaluate(f), answer)
        assert.equal(readFileSync(join(dir, 'asked.txt'), 'utf8'), text)
      }
    })
    await check('a download', async () => {
      await input.send(clickAt(await at('file')))
      assert.equal(await appears(join(dir, 'downloads/probe.txt')), 'from the editor')
      assert.equal((await seen('click')).length, 1)
    })
    await check('the title and the shortcuts of the window', async () => {
      const title = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-Process -Id $env:OIP_PID).MainWindowTitle'],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, OIP_PID: String(child.pid) } })
      assert.match(title, /^Palletizing demo.* Native\s*$/)
      // The field keeps its keys. F5 is for the window.
      await input.send(clickAt(await at('text')), tap(0x74))
      assert.ok(await until(() => window.__oip.store.getState().running), 'F5 did not start the run')
      await input.send(shift, tap(0x74), letGo)
      assert.ok(await until(() => !window.__oip.store.getState().running), 'Shift and F5 did not stop it')
      // Something in the page may want the key for itself, such as the field that records a shortcut.
      await clear()
      await evaluate(() => { document.getElementById('text').onkeydown = e => e.preventDefault() })
      await input.send(tap(0x74), tap(0x41))
      await saw('keyup', { target: 'text', code: 'KeyA' })
      assert.equal(await evaluate(() => window.__oip.store.getState().running), false, 'F5 ran although the page took it')
      await evaluate(() => { document.getElementById('text').onkeydown = null })
    })
    await check('a folder to import', async () => {
      rmSync(join(dir, 'asked.txt'), { force: true })
      await onClick(() => {
        document.querySelector('[data-testid="catalog-import"]').click()
        setTimeout(() => document.querySelector('[data-testid="catalog-import-robot"]').click(), 200)
      })
      const links = await until(() => window.__oip.store.getState().packageEdit && window.__oip.store.getState().userPackages
        .find(p => p.name === 'flapper')?.geometry.links.map(link => link.name))
      // The editor gives an arm a tool of its own.
      assert.deepEqual(links?.slice(0, 2), ['base', 'flap'])
      assert.ok(!existsSync(join(dir, 'asked.txt')), 'The import had something to say')
      // A second press of Enter asks for no second folder, and a page that is busy still gets the one that was picked.
      await evaluate(() => {
        const names = window.probe.names = []
        for (const i of [0, 1]) window.__oipNative.pickFolder().then(folder => { names[i] = folder?.name ?? null })
        for (const end = performance.now() + 2500; performance.now() < end;);
      })
      assert.deepEqual(await until(() => window.probe.names[0] && window.probe.names), ['import', null])
    })
    await check('minimizing hides the page and keeps its size', async () => {
      const size = () => evaluate(() => [innerWidth, innerHeight])
      const before = await size()
      await input.send({ name: 'show', value: 7 })
      assert.ok(await until(() => document.visibilityState === 'hidden'), 'The page is still drawn')
      assert.deepEqual(await size(), before)
      await input.send({ name: 'show', value: 4 })
      assert.ok(await until(() => document.visibilityState === 'visible'), 'The page stayed hidden')
      assert.deepEqual(await size(), before)
      await input.send(clickAt(await at('pad')))
      await saw('click', { target: 'pad' })
    })
    await check('a page that asks before it loads again', async () => {
      rmSync(join(dir, 'asked.txt'), { force: true })
      await evaluate(() => {
        addEventListener('beforeunload', e => e.preventDefault())
        setTimeout(() => location.reload())
      })
      assert.match(await appears(join(dir, 'asked.txt')), /Reload anyway/)
      assert.ok(await until(() => !window.probe), 'It did not load again')
    })
  } finally {
    input.close()
    bare?.close()
    await browser.close()
    if (spawnedPids.has(child.pid)) child.kill()
  }
}

const { vite } = await startServer({ production: true, distDir: join(dirname(exe), 'dist') })
try {
  for (const scale of [1, 1.25]) await run(scale)
} finally {
  await vite.kill()
}
if (failed.length) {
  console.error('FAIL native input: ' + failed.join(', '))
  process.exitCode = 1
} else console.log('PASS native input')
