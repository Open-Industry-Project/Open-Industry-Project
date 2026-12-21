// Exercise the real HTTP endpoint and the sandboxed resource. Only the Apps host is simulated.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { chromium } from 'playwright'
import { startViewerServer } from './server.mjs'

const mime = 'text/html;profile=mcp-app'
const client = new Client({ name: 'viewer-test', version: '1.0.0' }, {
  capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [mime] } } },
})
const name = 'show_palletizer'
const call = args => client.callTool({ name, arguments: args })

async function widget() {
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name), [name])
  const tool = tools.find(t => t.name === name)
  assert.equal(tool?.annotations?.readOnlyHint, true)
  const uri = tool._meta.ui.resourceUri
  assert.match(uri, /^ui:\/\//)
  const { resources } = await client.listResources()
  assert.deepEqual(resources.map(resource => resource.uri), [uri])
  const listed = resources.find(r => r.uri === uri)
  assert.equal(listed?.mimeType, mime)
  const args = { timeSeconds: 3, view: 'home' }
  const result = await call(args)
  assert.ok(!result.isError)
  assert.equal(result.structuredContent.timeSeconds, 3)
  const selected = await call({ ...args, partId: 'pt_1' })
  assert.equal(selected.structuredContent.partId, 'pt_1')
  for (const invalid of [{ timeSeconds: -1 }, { timeSeconds: 25 }, { view: 'unsupported' }, { partId: 'absent' }]) {
    const rejected = await call({ ...args, ...invalid }).catch(error => {
      assert.equal(error.code, -32602, error.message)
      return { isError: true }
    })
    assert.equal(rejected.isError, true, 'Accepted invalid arguments ' + JSON.stringify(invalid))
  }
  const { contents: [resource] } = await client.readResource({ uri })
  assert.equal(resource.uri, uri)
  assert.equal(resource.mimeType, mime)
  const csp = resource._meta?.ui?.csp ?? listed._meta?.ui?.csp
  const assets = (csp.resourceDomains ?? []).join(' ')
  const policy = [
    "default-src 'none'", "script-src 'unsafe-inline' 'wasm-unsafe-eval' " + assets,
    "style-src 'unsafe-inline' " + assets, 'img-src data: ' + assets, 'font-src data: ' + assets,
    'connect-src data: ' + (csp.connectDomains ?? []).join(' '),
  ].join('; ')
  const html = resource.text.replace(/<head[^>]*>/i, `$&<meta http-equiv="Content-Security-Policy" content="${policy}">`)
  assert.ok(html.includes(policy))
  return { html, result }
}

function mount({ src, result }) {
  const frame = document.querySelector('iframe')
  const send = message => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...message }, '*')
  window.showResult = params => send({ method: 'ui/notifications/tool-result', params })
  window.messages = []
  window.addEventListener('message', event => {
    if (event.source !== frame.contentWindow || event.data?.jsonrpc !== '2.0') return
    const { id, method, params } = event.data
    window.messages.push({ method, params })
    if (method === 'ui/initialize') {
      send({ id, result: {
        protocolVersion: params.protocolVersion,
        hostInfo: { name: 'Local test host', version: '1.0.0' },
        hostCapabilities: { openLinks: {}, updateModelContext: { text: {}, structuredContent: {} } },
        hostContext: { displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'],
          containerDimensions: { width: frame.clientWidth, height: frame.clientHeight } },
      } })
    } else if (method === 'ui/notifications/initialized') {
      window.showResult(result)
    } else if (method === 'ui/update-model-context' || method === 'ui/open-link') {
      send({ id, result: {} })
    } else if (method === 'ui/request-display-mode') {
      frame.classList.toggle('full', params.mode === 'fullscreen')
      send({ id, result: { mode: params.mode } })
      send({ method: 'ui/notifications/host-context-changed', params: { displayMode: params.mode } })
    }
  })
  frame.src = src
}

// A sandboxed opaque origin cannot fetch loopback URLs in Chromium. Proxy the
// declared HTTPS origin to the local server without relaxing browser permissions.
const preview = process.argv[2]
const local = preview ? undefined : await startViewerServer({ port: 0, publicOrigin: 'https://viewer.example' })
let browser
try {
  const endpoint = new URL(preview || local.url)
  const clientUrl = local?.localUrl ?? endpoint.href
  assert.equal(endpoint.protocol, 'https:')
  assert.equal(endpoint.pathname, '/mcp')
  const standalone = await fetch(new URL('/', clientUrl), { method: 'HEAD' })
  assert.equal(standalone.status, 200)
  assert.match(standalone.headers.get('content-type'), /^text\/html/)
  for (const path of ['/widget.json', '/app/', '/viewer/mcp/server.mjs', '/assets/index.js', '/.git/config']) {
    assert.equal((await fetch(new URL(path, clientUrl))).status, 404, path)
  }
  assert.equal((await fetch(clientUrl)).status, 405)
  assert.equal((await fetch(clientUrl, { method: 'POST', headers: { Origin: 'https://unknown.example' } })).status, 403)
  await client.connect(new StreamableHTTPClientTransport(new URL(clientUrl)))
  const resource = await widget()
  browser = await chromium.launch({ headless: true, channel: 'chromium' })
  const page = await browser.newPage({ viewport: { width: 1200, height: 720 }, reducedMotion: 'reduce' })
  const errors = []
  page.on('pageerror', e => { console.error(e.message); errors.push(e.message) })
  page.on('console', msg => {
    if (process.env.OIP_VIEWER_DEBUG) console.log(msg.type(), msg.text())
    if (msg.type() === 'error') errors.push(msg.text())
  })
  await page.context().route('**/*', async route => {
    const target = new URL(route.request().url())
    if (process.env.OIP_VIEWER_DEBUG) console.log('Request', target.pathname.slice(0, 120))
    if (target.origin === endpoint.origin) {
      if (!local) return route.continue()
      const response = await route.fetch({ url: new URL(target.pathname, clientUrl).href })
      return route.fulfill({ response })
    }
    if (target.protocol === 'data:') return route.continue()
    errors.push('Unexpected request to ' + target.origin)
    return route.abort()
  })
  const host = 'https://chat.example/test-host'
  const src = 'https://sandbox.example/widget'
  await page.route(src, route => route.fulfill({ contentType: 'text/html', body: resource.html }))
  await page.route(host, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
  <link rel="icon" href="data:,"><style>
    body{margin:40px auto;width:1024px;background:#f3f5fa;color:#25364b;font:16px/1.5 system-ui}
    iframe{display:block;width:100%;height:560px;border:0;border-radius:12px;margin-top:18px}
    .full{position:fixed;inset:0;margin:0;width:100vw;height:100vh;border-radius:0}
  </style><b>Open Industry Project</b> &nbsp; / &nbsp; Local MCP Apps test host
  <iframe title="Palletizer" sandbox="allow-scripts"></iframe>` }))
  await page.goto(host)
  await page.evaluate(mount, { src, result: resource.result })
  const frame = page.frameLocator('iframe')
  await frame.locator('body[data-ready="true"], #fallback:not([hidden])').waitFor({ timeout: 90000 }).catch(error => {
    throw Error(errors.join('\n') || error.message)
  })
  assert.deepEqual(errors, [])
  assert.equal(await frame.locator('body').getAttribute('data-ready'), 'true')
  assert.match(await frame.locator('#recording').textContent(), /60 fps/)
  assert.deepEqual(await page.evaluate(() => window.messages.map(m => m.method).filter(m => m.includes('initialize'))),
    ['ui/initialize', 'ui/notifications/initialized'])
  assert.equal(await frame.locator('#play').getAttribute('aria-label'), 'Play')
  assert.equal(await frame.locator('#top').getAttribute('aria-pressed'), 'false')
  assert.equal(Number(await frame.locator('#timeline').inputValue()), 3)
  const box = await frame.locator('#scene').boundingBox()
  await page.mouse.click(box.x + box.width / 2 + box.height * .093, box.y + box.height * .772)
  await frame.locator('#part-id').waitFor()
  const id = await frame.locator('#part-id').innerText()
  assert.ok(id.trim())
  await page.waitForFunction(() => window.messages.some(m => m.method === 'ui/update-model-context'))
  const context = await page.evaluate(() => window.messages.find(m => m.method === 'ui/update-model-context').params)
  assert.deepEqual(context.structuredContent, {
    partId: id, name: await frame.locator('#part-name').innerText(), timeSeconds: 3, simulationTime: 27,
  })
  assert.ok(context.content.some(block => block.type === 'text' && block.text.includes(id)))
  await page.screenshot({ path: fileURLToPath(new URL('../../e2e/out/viewer/chat.png', import.meta.url)) })
  await frame.locator('#clear').click()
  await page.waitForFunction(() => window.messages.some(m => m.method === 'ui/update-model-context' && m.params.structuredContent.partId === null))

  // Ask for the clicked machine again after the user moved away from that instant.
  await frame.locator('#timeline').fill('8')
  const followup = await call({ partId: id, view: 'top', timeSeconds: 3 })
  assert.ok(!followup.isError)
  assert.equal(followup.structuredContent.name, context.structuredContent.name)
  await page.evaluate(result => window.showResult(result), followup)
  await frame.locator('#top[aria-pressed="true"]').waitFor()
  assert.equal(Number(await frame.locator('#timeline').inputValue()), 3)
  assert.equal(await frame.locator('#part-id').innerText(), id)
  assert.equal(await frame.locator('#part-name').innerText(), context.structuredContent.name)
  // Exclude the selection card. Clearing the highlight must change the actual drawing.
  const overhead = () => page.screenshot({ clip: { ...box, height: box.height - 112 } })
  const highlighted = await overhead()
  assert.deepEqual(await page.evaluate(() => window.messages.filter(m => m.method === 'ui/update-model-context')
    .map(m => m.params.structuredContent.partId)), [id, null], 'A tool result must not echo a user selection')
  await frame.locator('#clear').click()
  await frame.locator('#scene').evaluate(() => new Promise(requestAnimationFrame))
  assert.ok(!highlighted.equals(await overhead()), 'The named machine must be highlighted in the overhead view')

  for (const mode of ['fullscreen', 'inline']) {
    await frame.locator('#fullscreen').click()
    await page.waitForFunction(value => window.messages.some(m => m.method === 'ui/request-display-mode' && m.params.mode === value), mode)
    await frame.locator(mode === 'fullscreen' ? '#fullscreen[aria-label="Exit fullscreen"]' : '#fullscreen[aria-label="Enter fullscreen"]').waitFor()
  }
  assert.deepEqual(errors, [])

  // A host can disallow Wasm even if all of the declared asset origins are allowed.
  resource.html = resource.html.replace("'wasm-unsafe-eval'", '')
  await page.locator('iframe').evaluate(frame => { frame.src = frame.src })
  const fallback = frame.locator('#fallback')
  await fallback.waitFor({ timeout: 90000 })
  assert.equal(await fallback.getAttribute('href'), new URL('/palletizer.html', endpoint).href)
  assert.match(await frame.locator('#status').innerText(), /wasm|WebAssembly/i)
  await fallback.click()
  await page.waitForFunction(url => window.messages.some(m => m.method === 'ui/open-link' && m.params.url === url),
    new URL('/palletizer.html', endpoint).href)
  assert.deepEqual(errors.filter(message => !/wasm|WebAssembly/i.test(message)), [])
  console.log('PASS viewer MCP discovery, tool validation, sandbox, selected part, timing, display modes and fallback', id)
} finally {
  await browser?.close()
  await client.close()
  await local?.close()
}
