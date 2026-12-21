// Capture with the browser's scene compiler. Only the player bundle and its
// immutable replay are included in the HTML, so it also runs from file URLs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { build } from 'vite'
import { startServer } from '../e2e/_server.mjs'
import { bundledLicenses } from './lib/bundled-licenses.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = join(root, 'dist-viewer')
const cache = join(root, '.scratch', 'viewer')
const file = join(cache, 'palletizer.gz')
const args = process.argv.slice(2)
if (args.length && (args.length !== 1 || args[0] !== '--reuse')) throw Error('usage: npm run build-viewer [-- --reuse]')

async function record() {
  const { port, vite } = await startServer({ isolated: true })
  let browser
  try {
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => {
      if (m.type() === 'error') errors.push(m.text())
      else if (m.type() !== 'debug') console.log(m.text())
    })
    await page.routeWebSocket(url => url.searchParams.has('token'), () => {})
    // Mount only the capture modules, without starting the editor.
    await page.route('**/app/viewer-capture.html', route => route.fulfill({
      contentType: 'text/html',
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
      body: '<!doctype html><link rel="icon" href="data:,">',
    }))
    await page.goto('http://localhost:' + port + '/app/viewer-capture.html')
    const chunks = []
    await page.exposeFunction('receiveChunk', base64 => chunks.push(Buffer.from(base64, 'base64')))
    await page.evaluate(async () => {
      const { capturePalletizer } = await import('/scripts/lib/capturePalletizer.ts')
      const blob = await capturePalletizer()
      const size = 1024 * 1024
      for (let offset = 0; offset < blob.size; offset += size) {
        const bytes = new Uint8Array(await blob.slice(offset, offset + size).arrayBuffer())
        await window.receiveChunk(bytes.toBase64())
      }
    })
    if (errors.length) throw Error(errors.join('\n'))
    mkdirSync(cache, { recursive: true })
    writeFileSync(file, Buffer.concat(chunks))
  } finally {
    await browser?.close()
    vite.kill()
  }
}

if (!args.includes('--reuse')) await record()
const recording = readFileSync(file)
console.log('Compressed capture', recording.length, 'bytes')
mkdirSync(outDir, { recursive: true })
const { output } = await build({
  configFile: false, root, publicDir: false, base: './', logLevel: 'warn',
  plugins: [bundledLicenses({ emit: true })],
  build: {
    outDir, write: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    target: 'es2022', cssCodeSplit: false,
    rollupOptions: { input: resolve(root, 'viewer/main.ts'), output: { format: 'es', codeSplitting: false } },
  },
})
const [script, ...others] = output.filter(part => part.type === 'chunk')
if (!script || others.length) throw Error('Expected one standalone viewer module')
for (const name of Object.keys(script.modules)) {
  if (/\/src\/(editor|sim|plc)\//.test(name.replaceAll('\\', '/'))) throw Error('Unexpected viewer dependency ' + name)
}
const css = output.find(part => part.fileName.endsWith('.css')).source
const licenses = output.find(part => part.fileName === 'THIRD_PARTY_LICENSES.txt').source
const notices = ['LICENSE', 'public/fonts/LICENSE-plex.txt'].map(f => readFileSync(join(root, f), 'utf8')).concat(licenses).join('\n')
const template = readFileSync(join(root, 'viewer/index.html'), 'utf8')
const html = template.replace('/* styles */', () => css)
  .replace('/* module */', () => script.code.replace(/<\/script/gi, '<\\/script'))
  .replace('<!-- recording -->', () => recording.toString('base64'))
  .replace('<!-- notices -->', () => notices.replace(/<\/script/gi, '<\\/script'))
const path = join(outDir, 'palletizer.html')
writeFileSync(path, html)
writeFileSync(join(outDir, 'embed.html'), readFileSync(join(root, 'viewer/embed.html')))
console.log('Built', path, '(' + (Buffer.byteLength(html) / 1e6).toFixed(1) + ' MB)')
