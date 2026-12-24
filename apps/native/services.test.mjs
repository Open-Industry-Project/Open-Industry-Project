import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { renderLicenses } from '../../scripts/lib/bundled-licenses.mjs'
import { formatBuildVersion, numericBuildVersion } from '../../scripts/lib/build-id.mjs'
import { cefFiles } from '../../scripts/lib/nativeCef.mjs'
import { plctagFiles } from '../../scripts/lib/nativePlctag.mjs'
import { rustLicenses } from '../../scripts/lib/rust-licenses.mjs'
import { streamOptions } from '../../scripts/live-link-client.mjs'
import { installedName, settings as installerSettings } from '../../scripts/native-installer.mjs'
import { defaultVersion, settings, installer, manifest, packageFiles, stagedFiles } from '../../scripts/native-package.mjs'
import { PLATFORMS, carriesSignature, checkFiles, nextVersion } from '../../scripts/native-release.mjs'
import { desktopTargets, stageDesktop, stageVersion } from '../../scripts/native-stage.mjs'

const source = readFileSync(new URL('src/services/bridge.js', import.meta.url), 'utf8')

/** A tab's session storage, which outlives a reload of its page. */
function tabStorage() {
  const kept = new Map()
  return { getItem: k => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: k => void kept.delete(k) }
}

function bridge(native = { token: 'test' }, sessionStorage = tabStorage()) {
  const calls = []
  const win = { __oipNative: native, addEventListener: (name, fn) => { win[name] = fn } }
  win.top = win
  let channel
  let stall
  const push = text => channel.enqueue(new TextEncoder().encode(text))
  const fetch = async (path, opts) => {
    assert.equal(path, '/__native/test/services')
    assert.equal(opts.mode, 'same-origin')
    assert.equal(opts.redirect, 'error')
    const call = JSON.parse(opts.body)
    calls.push(call)
    if (call.op === 'events') return new Response(new ReadableStream({ start(c) { channel = c } }))
    if (call.op === stall?.op) await stall.wait
    if (call.op === 'connect' || call.op === 'poll') return Response.json({ error: '', id: 5 })
    return Response.json({ enabled: call.data })
  }
  runInNewContext(source, { window: win, crypto, fetch, console, btoa, atob, TextDecoderStream, sessionStorage })
  return { win, calls, push, end: () => channel.close(), block(op) {
    const { promise, resolve } = Promise.withResolvers()
    stall = { op, wait: promise }
    return resolve
  } }
}

test('services are inert in a benchmark and start closed in the editor', async () => {
  assert.equal(bridge({ token: 'test', bench: true }).win.oipAgent, undefined)
  const { win, calls } = bridge()
  assert.equal((await win.oipAgent.doorState()).enabled, false)
  assert.equal((await win.oipLiveLink.linkState()).enabled, false)
  win.oipAgent.serve(null)
  await win.oipPlcIo.close()
  assert.equal(calls.length, 0)
})

test('the editor shares one ordered channel for calls, values and TCP bytes', async () => {
  const { win, calls, push } = bridge()
  const agent = win.oipAgent
  const link = win.oipLiveLink
  const plc = win.oipPlcIo
  agent.onCall(({ id }) => agent.reply(id, { ok: true, text: 'done' }))
  link.onAsk(({ n }) => link.answer({ n, answer: [] }))
  let received
  const off = plc.onData(({ bytes }) => { received = [...bytes] })
  await Promise.all([agent.setDoor(true), link.setLink(true), plc.connect({ host: '127.0.0.1', port: 1234 })])
  await agent.whenEnabled()
  agent.serve([{ name: 'get_context' }])
  push('["call",{"id":7}]\n["ask",')
  push('{"n":9}]\n["data",{"bytes":"AH//"}]\n')
  plc.write(5, new Uint8Array([0, 127, 255]))
  plc.write(5, new Uint8Array([1]))
  plc.drop(5)
  await setImmediate()
  assert.deepEqual(received, [0, 127, 255])
  assert.deepEqual(calls.filter(c => c.op === 'reply').map(c => c.data.id), [7, 9])
  assert.deepEqual(calls.filter(c => c.op === 'write' || c.op === 'drop').map(c => c.data.bytes), ['AH//', 'AQ==', undefined])
  assert.equal(calls.filter(c => c.op === 'events').length, 1)
  assert.equal(new Set(calls.map(c => c.page)).size, 1)
  off()
  win.pagehide()
  assert.equal(calls.at(-1).op, 'close')
})

test('only a reload an agent asked for reconnects the page, once', async () => {
  const tab = tabStorage()
  const open = () => bridge(undefined, tab)
  const eventsOf = page => page.calls.filter(c => c.op === 'events').length
  const ask = async (page, reply) => {
    await page.win.oipAgent.setDoor(true)
    page.win.oipAgent.onShell(({ id }) => page.win.oipAgent.reply(id, reply))
    page.push('["shell",{"id":3,"op":"openFolder","args":{}}]\n')
    await setImmediate()
    page.win.pagehide()
  }

  await ask(open(), { ok: true, text: 'reloading' })
  const back = open()
  await setImmediate()
  assert.equal(eventsOf(back), 1)
  assert.equal((await back.win.oipAgent.doorState()).enabled, false)
  back.push('["door",{"enabled":true,"url":"http://127.0.0.1:5189/mcp"}]\n')
  await back.win.oipAgent.whenEnabled()
  back.win.oipAgent.serve([{ name: 'get_context' }])
  await setImmediate()
  assert.deepEqual(back.calls.find(c => c.op === 'tools')?.data, [{ name: 'get_context' }])

  back.win.pagehide()
  const byHand = open()
  await setImmediate()
  assert.equal(byHand.calls.length, 0)

  for (const reply of [{ ok: true, text: 'already' }, { ok: false, error: 'no such folder' }]) {
    await ask(open(), reply)
    const next = open()
    await setImmediate()
    assert.equal(next.calls.length, 0)
  }
})

test('the Live link sample client reads large name lists without contacting a server', t => {
  const workspace = mkdtempDisposableSync(join(import.meta.dirname, '.live-link-test-'))
  t.after(() => workspace.remove())
  const path = join(workspace.path, 'watch.json')
  const tags = ['Eye', 'Lamp'].flatMap(tag => Array.from({ length: 10_000 }, (_, i) => `${tag}[${i}]`))
  writeFileSync(path, '\uFEFF' + JSON.stringify(tags))
  const options = streamOptions(['--source', 'line.st', '--names', path])
  assert.equal(options.source, 'line.st')
  assert.deepEqual(JSON.parse(options.body), { names: tags })
  assert.deepEqual(JSON.parse(streamOptions([]).body), { all: true })
  assert.deepEqual(JSON.parse(streamOptions(['A', 'B']).body), { names: ['A', 'B'] })
  assert.throws(() => streamOptions(['--names', path, 'A']), /one --names/)
  assert.throws(() => streamOptions(['--names', path, '--names', path]), /one --names/)
  assert.throws(() => streamOptions(['--names']))
  for (const invalid of [[], [''], [1], ['é'.repeat(501)], [...tags, 'TooMany'], Array(1200).fill('x'.repeat(999))]) {
    writeFileSync(path, JSON.stringify(invalid))
    assert.throws(() => streamOptions(['--names', path]))
  }
})

test('a Live link value sample settles after the desktop accepts it in order', async () => {
  const { win, calls, block } = bridge()
  const link = win.oipLiveLink
  await link.setLink(true)
  const release = block('publish')
  link.program({ id: 'array', variables: 0 })
  const tags = ['Eye', 'Lamp'].flatMap(tag => Array.from({ length: 10_000 }, (_, i) => [`${tag}[${i}]`, i]))
  let delivered = false
  const sent = link.values({ scan: 21, time: 0.21, values: tags, missing: [] }).then(() => { delivered = true })
  await setImmediate()
  assert.equal(delivered, false)
  assert.deepEqual(calls.filter(c => c.op === 'publish').map(c => c.data.what), ['program'])
  release()
  await sent
  assert.equal(delivered, true)
  const sample = calls.at(-1).data.value
  assert.equal(sample.scan, 21)
  assert.equal(sample.values.length, 20_000)
  assert.deepEqual(sample.values.at(-1), ['Lamp[9999]', 9999])
})

test('a lost stream retires old socket queues and notifies the PLC consumer', async () => {
  const { win, calls, push, end, block } = bridge()
  const plc = win.oipPlcIo
  const seen = []
  plc.onConnection(peer => seen.push([peer.id, peer.open]))
  await plc.connect({ port: 502 })
  push('["connection",{"id":5,"link":0,"open":true}]\n')
  const resume = block('write')
  plc.write(5, new Uint8Array([1]))
  plc.write(5, new Uint8Array([2]))
  await setImmediate()
  end()
  await setImmediate()
  assert.deepEqual(seen, [[5, true], [5, false]])
  await plc.connect({ port: 502 })
  resume()
  await setImmediate()
  const events = calls.filter(c => c.op === 'events')
  assert.notEqual(events[0].page, events[1].page)
  assert.deepEqual(calls.filter(c => c.op === 'write').map(c => c.data.bytes), ['AQ=='])
  win.pagehide()
})

test('native Modbus shares endpoint approvals, ordered input writes and stream retirement', async () => {
  const { win, calls, push, end, block } = bridge()
  const plc = win.oipPlcIo
  const release = block('connect')
  const first = plc.connect({ link: 0, port: 1502 })
  const next = plc.poll.start({ link: 1, port: 2502 })
  const seen = []
  plc.poll.onState(event => seen.push(event?.outputs?.Ready))
  await setImmediate()
  assert.ok(!calls.some(c => c.op === 'poll'))
  release()
  await first
  const { id } = await next
  plc.poll.latch(id, { Beam: true })
  plc.poll.latch(id, { Beam: false })
  push('["poll",{"id":5,"link":1,"outputs":{"Ready":true}}]\n')
  await setImmediate()
  assert.deepEqual(calls.filter(c => c.op === 'pollTags').map(c => c.data.tags.Beam), [true, false])
  end()
  await setImmediate()
  assert.deepEqual(seen, [true, undefined])
})

test('the named PLC links answer by event, in order, and end with the services', async () => {
  const { win, calls, push, end } = bridge()
  const sent = op => calls.filter(c => c.op === op).map(c => c.data)
  assert.equal((await win.oipEip.exchange({ link: 1, writes: [], reads: [] })).error, 'not connected')
  assert.equal(calls.length, 0)
  const opened = win.oipOpcUa.connect({ link: 1, endpoint: 'opc.tcp://plc:4840' })
  const cycle = win.oipOpcUa.exchange({ link: 1, writes: [{ nodeId: 'ns=1;s=A', builtin: 10, value: -0 }], reads: [] })
  await setImmediate()
  assert.deepEqual(sent('opcua').map(c => [c.call, c.options.link]), [['open', 1], ['exchange', 1]])
  assert.ok(Object.is(sent('opcua')[1].options.writes[0].value, -0))
  push(JSON.stringify(['answer', { n: sent('opcua')[1].n, value: { error: '', writes: ['Good'], reads: [] } }]) + '\n')
  push(JSON.stringify(['answer', { n: sent('opcua')[0].n, value: { error: '' } }]) + '\n')
  assert.equal((await opened).error, '')
  assert.deepEqual([...(await cycle).writes], ['Good'])

  const server = win.oipOpcUaServer
  const wrote = []
  const stopped = []
  server.onWrite(e => wrote.push([e.name, e.value, e.link]))
  server.onStopped(e => stopped.push(e.link))
  const started = server.start({ link: 2, port: 4841, network: false })
  await setImmediate()
  push(JSON.stringify(['answer', { n: sent('opcuaServer')[0].n, value: { error: '', endpoint: 'opc.tcp://127.0.0.1:4841' } }]) + '\n')
  assert.equal((await started).endpoint, 'opc.tcp://127.0.0.1:4841')
  push('["opcua-write",{"link":2,"writes":[{"name":"L[0]","value":1},{"name":"L[1]","value":2}]}]\n')
  const waiting = win.oipAds.bind({ tags: [] })
  await setImmediate()
  assert.deepEqual(wrote, [['L[0]', 1, 2], ['L[1]', 2, 2]])
  end()
  assert.equal((await waiting).error, 'not connected')
  assert.deepEqual(stopped, [2])
})

test('polling preserves signed zero in the initial image and later REAL changes', async () => {
  const { win, calls } = bridge()
  const plc = win.oipPlcIo
  const { id } = await plc.poll.start({ link: 1, port: 2502, initial: { Velocity: -0 } })
  plc.poll.latch(id, { Velocity: 0 })
  plc.poll.latch(id, { Velocity: -0, Label: '-0.0' })
  await setImmediate()
  assert.equal(calls.find(c => c.op === 'poll').data.initial.Velocity, -0)
  assert.deepEqual(calls.filter(c => c.op === 'pollTags').map(c => c.data.tags), [
    { Velocity: 0 }, { Velocity: -0, Label: '-0.0' },
  ])
  win.pagehide()
})

test('only one PLC approval is pending and cancelled links skip their prompt', async () => {
  const { win, calls, block } = bridge()
  const plc = win.oipPlcIo
  const resume = block('connect')
  const connections = [0, 1, 2].map(link => plc.connect({ link, port: 502 }))
  const prompted = () => calls.filter(c => c.op === 'connect').map(c => c.data.link)
  await setImmediate()
  assert.deepEqual(prompted(), [0])
  await plc.close({ link: 1 })
  resume()
  const responses = await Promise.all(connections)
  assert.deepEqual(prompted(), [0, 2])
  assert.equal(responses[1].error, 'Link cancelled')
  win.pagehide()
})

test('rolling build version formats CalVer with commit metadata and OS numeric parts', () => {
  const jan5 = Date.UTC(2026, 0, 5, 23, 30) / 1000
  assert.equal(formatBuildVersion('ef32eec1', jan5), '2026.1.5+ef32eec1')
  assert.equal(formatBuildVersion('ef32eec1+dirty', jan5), '2026.1.5+ef32eec1.dirty')
  assert.equal(formatBuildVersion('unknown', 0), '0.0.0-dev')
  assert.equal(numericBuildVersion(3, jan5), '2026.1.5')
  assert.equal(numericBuildVersion(4, jan5, '42'), '2026.1.5.42')
  assert.equal(numericBuildVersion(4, 0, '42'), '0.0.0.42')
})

test('update descriptors require an explicit signer, HTTPS and matching identity', () => {
  const url = ['--update-url', 'https://example.invalid/apps/']
  assert.equal(defaultVersion(new Date('2026-01-05T12:00:00Z'), '42'), '2026.1.5.42')
  assert.throws(() => defaultVersion(new Date('2026-01-05T12:00:00Z'), '70000'), /Build number/)
  assert.match(settings([]).file, /-unsigned\.msix$/)
  assert.throws(() => settings(url), /signed/)
  const args = ['--version', '1.2.3.4', '--thumbprint', '1'.repeat(40), '--publisher', 'CN=Tools & Co']
  assert.throws(() => settings([...args, '--update-url', 'http://example.invalid/']), /HTTPS/)
  const xml = installer(settings([...args, ...url]))
  assert.match(xml, /CN=Tools &amp; Co/)
  assert.ok(xml.includes('https://example.invalid/apps/oip-native-1.2.3.4-x64.msix'))
  assert.ok(xml.includes('https://example.invalid/apps/oip-native.appinstaller'))
  const appx = manifest(settings(args))
  assert.ok(appx.includes('<uap:FileType>.oip</uap:FileType>'))
  assert.ok(appx.includes('<uap:FileType>.oippart</uap:FileType>'))
  // Unquoted, a link could carry arguments of its own (apps/native/src/link.rs).
  assert.ok(appx.includes('<uap3:Protocol Name="openindustry" Parameters="&quot;%1&quot;">'))
})

function packageFixture(t) {
  const workspace = mkdtempDisposableSync(join(import.meta.dirname, '.package-test-'))
  t.after(() => workspace.remove())
  const stage = join(workspace.path, 'stage')
  const out = join(workspace.path, 'packages')
  const dist = join(workspace.path, 'dist')
  for (const dir of [stage, out, dist]) mkdirSync(dir)
  writeFileSync(join(dist, 'index.html'), 'editor')
  return { stage, out, dist, marker: join(stage, 'desktop-assets.json') }
}

test('desktop builds select both the editor and the staged headless executable', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const args = desktopTargets(platform)
    const selected = flag => args.filter((_, i) => args[i - 1] === flag)
    assert.deepEqual(selected('-p'), ['oip-native', 'oip-headless'])
    assert.equal(args.includes('--lib'), platform === 'win32')
    assert.deepEqual(selected('--bin'), platform === 'win32' ? ['oip-headless'] : ['oip-native', 'oip-headless'])
  }
})

test('failed runtime or executable staging invalidates the manifest until a complete build', async t => {
  const { stage, dist, marker } = packageFixture(t)
  writeFileSync(marker, '["old"]')
  await assert.rejects(stageDesktop(stage, dist, async () => {
    assert.equal(existsSync(marker), false)
    throw Error('executable locked')
  }), /executable locked/)
  assert.equal(existsSync(marker), false)
  await stageDesktop(stage, dist, async () => {
    await setImmediate()
    assert.equal(existsSync(marker), false)
  })
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), ['index.html'])
  assert.deepEqual(readdirSync(stage), ['desktop-assets.json'])
})

test('shared Rust notices are independent of the order that workers finish', () => {
  const render = targets => renderLicenses('OIP', rustLicenses(new Set(targets)))
  const targets = ['world', 'renderer', 'physics', 'axis', 'plc-text', 'recording', 'components']
  const expected = render(targets)
  assert.ok(expected.includes('parry3d@'))
  assert.ok(expected === render(targets.toReversed()))
})

test('a package needs all of Chromium and leaves out what the last web build did not list', t => {
  const { stage } = packageFixture(t)
  const put = file => {
    mkdirSync(dirname(join(stage, file)), { recursive: true })
    writeFileSync(join(stage, file), '')
  }
  put('locales/de.pak')
  const web = ['app/index.html', 'icons/pwa-512x512.png']
  const files = [...cefFiles(stage, 'win32'), 'oip-headless.exe', ...plctagFiles(), ...web.map(file => 'dist/' + file)]
  for (const file of [...files, 'dist/assets/old.js', 'runtime/oip-simulation.exe']) put(file)
  writeFileSync(join(stage, 'desktop-assets.json'), JSON.stringify(web))
  assert.deepEqual(stagedFiles(stage, 'win32').sort(), files.sort())
  for (const file of ['oip-native.dll', 'libcef.dll', 'LICENSES-Chromium.html', 'locales/de.pak']) assert.ok(files.includes(file), file)
  rmSync(join(stage, 'libcef.dll'))
  assert.throws(() => stagedFiles(stage, 'win32'), /libcef\.dll/)
})

test('an installer keeps the names that installed copies and shortcuts use', () => {
  assert.equal(installedName('oip-native.exe', 'win32'), 'Open Industry Project.exe')
  // Chromium's starter loads the library with its own name.
  assert.equal(installedName('oip-native.dll', 'win32'), 'Open Industry Project.dll')
  assert.equal(installedName('oip-native', 'linux'), 'open-industry-project')
  assert.equal(installedName('oip-headless.exe', 'win32'), 'oip-headless.exe')
  assert.throws(() => installerSettings(['--version', '2026.12.21.4']), /three numbers/)
  assert.throws(() => installerSettings([]), /three numbers/)
})

test('a release takes the next number of its month', () => {
  const day = new Date('2026-12-22T00:00:00Z')
  assert.equal(nextVersion(['2026.12.9', '2026.12.10'], day), '2026.12.11')
  assert.equal(nextVersion(['2026.12.9'], new Date('2027-01-01T00:00:00Z')), '2027.1.1')
  assert.equal(nextVersion(['0.1.0'], day), '2026.12.1')
  assert.throws(() => nextVersion(['2027.1.1'], day), /clock/)
})

test('a release is published only as the files its feeds describe', t => {
  const { out } = packageFixture(t)
  const version = '2026.12.10'
  const hash = text => createHash('sha512').update(text).digest('base64')
  for (const { feed, files } of PLATFORMS) {
    const listed = files(version).filter(f => !f.unlisted)
    for (const file of files(version)) writeFileSync(join(out, file.name), file.name)
    writeFileSync(join(out, feed), `version: ${version}\nfiles:\n${listed.map(f => `  - url: ${f.name}\n    sha512: ${hash(f.name)}\n    size: 1\n`).join('')}`)
  }
  assert.equal(checkFiles(out, version).length, 2)
  assert.throws(() => checkFiles(out, '2026.12.11'), /not version/)
  const setup = join(out, `Open-Industry-Project-Setup-${version}.exe`)
  writeFileSync(setup, 'another build')
  assert.throws(() => checkFiles(out, version), /not the file/)
  rmSync(setup)
  assert.throws(() => checkFiles(out, version), /missing/)
})

test('an unsigned Windows program is told from a signed one', () => {
  const program = Buffer.alloc(512)
  program.writeUInt32LE(64, 0x3c)
  program.writeUInt16LE(0x20b, 64 + 24)
  assert.equal(carriesSignature(program), false)
  program.writeUInt32LE(9000, 64 + 24 + 112 + 36)
  assert.equal(carriesSignature(program), true)
})

test('packaging preserves the previous MSIX and feed through failure and verifies before replacement', async t => {
  const { stage, out, dist, marker } = packageFixture(t)
  await stageDesktop(stage, dist, async () => {})
  const config = settings(['--publisher', 'CN=Fixture', '--thumbprint', '1'.repeat(40),
    '--update-url', 'https://example.invalid/test/'], '1.2.3.0')
  const args = { config, stage, out, mapping: 'files.txt', sdk: 'mock', ready: stageVersion(stage) }
  const msix = join(out, config.file)
  const feed = join(out, 'oip-native.appinstaller')
  writeFileSync(msix, 'old package')
  writeFileSync(feed, 'old descriptor')
  const previous = () => {
    assert.equal(readFileSync(msix, 'utf8'), 'old package')
    assert.equal(readFileSync(feed, 'utf8'), 'old descriptor')
  }
  const simulate = fail => (_tool, command) => {
    previous()
    const candidate = command.at(-1)
    assert.notEqual(candidate, msix)
    if (command[0] === 'pack') writeFileSync(candidate, 'candidate')
    if (command[0] === 'sign') writeFileSync(candidate, 'signed')
    if (command[0] === 'verify') assert.equal(readFileSync(candidate, 'utf8'), 'signed')
    if (command[0] === fail) throw Error('failed ' + fail)
  }
  for (const fail of ['pack', 'sign', 'verify']) {
    assert.throws(() => packageFiles(args, simulate(fail)), new RegExp('failed ' + fail))
    previous()
    assert.equal(readdirSync(out).length, 2)
  }
  assert.throws(() => packageFiles({ ...args, ready: 'stale' }, simulate()), /staging changed/)
  previous()
  assert.equal(existsSync(marker), true)
  assert.deepEqual(packageFiles(args, simulate()), { msix, feed })
  assert.equal(readFileSync(msix, 'utf8'), 'signed')
  assert.equal(readFileSync(feed, 'utf8'), installer(config))
  assert.equal(readdirSync(out).length, 2)
})
