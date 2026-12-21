// Build just the widget's display code. The server exposes only entries in this manifest.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { build } from 'vite'
import { buildVersion } from '../../scripts/lib/build-id.mjs'
import { bundledLicenses } from '../../scripts/lib/bundled-licenses.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dir = join(root, 'dist-viewer', 'mcp')
const replay = readFileSync(join(root, '.scratch', 'viewer', 'palletizer.gz'))
const raw = gunzipSync(replay)
const { capture, names, stats } = JSON.parse(raw.toString('utf8', 4, 4 + raw.readUInt32LE(0)))
const parts = Object.fromEntries([...new Set(capture.partIds)].filter(id => id && names[id]).map(id => [id, names[id]]))
const hash = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 16)
const recording = 'palletizer-' + hash(replay) + '.gz'
const appVersion = buildVersion()
const { output } = await build({
  configFile: false, root, publicDir: false, base: './', logLevel: 'warn',
  define: { __OIP_BUILD_VERSION__: JSON.stringify(appVersion) },
  plugins: [bundledLicenses({ emit: true })],
  build: {
    outDir: dir, write: false, target: 'es2022', assetsInlineLimit: 0, cssCodeSplit: false,
    rollupOptions: { input: join(root, 'viewer/mcp/widget.ts'), output: { format: 'es', codeSplitting: false } },
  },
})
const js = output.find(item => item.type === 'chunk' && item.isEntry)
const css = output.find(item => item.fileName.endsWith('.css'))
if (!js || !css || !output.some(item => item.fileName.endsWith('.wasm'))) throw Error('Missing viewer asset')
const files = []
function emit(name, bytes) {
  files.push(name)
  writeFileSync(join(dir, name), bytes)
}
mkdirSync(join(dir, 'assets'), {recursive: true})
for (const item of output) {
  if (item.type === 'chunk') {
    for (const id of Object.keys(item.modules)) {
      if (/\/src\/(editor|sim|plc)\//.test(id.replaceAll('\\', '/'))) throw Error('Unexpected viewer dependency ' + id)
    }
    emit(item.fileName, item.code)
  } else if (item.fileName === 'THIRD_PARTY_LICENSES.txt') {
    const licenses = ['LICENSE', 'public/fonts/LICENSE-plex.txt'].map(path => readFileSync(join(root, path), 'utf8'))
    emit(item.fileName, [...licenses, item.source].join('\n'))
  } else emit(item.fileName, item.source)
}
emit(recording, replay)
// Retain the standalone copy as a fallback for hosts that disable WebAssembly.
emit('palletizer.html', readFileSync(join(root, 'dist-viewer', 'palletizer.html')))
const template = readFileSync(join(root, 'viewer', 'index.html'), 'utf8')
  .replace('<style>/* styles */</style>', '<link rel="stylesheet" href="__ORIGIN__/' + css.fileName + '">')
  .replace('<script type="application/octet-stream" id="data"><!-- recording --></script>',
    '<meta name="oip-recording" content="__ORIGIN__/' + recording + '">')
  .replace('<script type="text/plain" id="licenses"><!-- notices --></script>', '<link rel="license" href="__ORIGIN__/THIRD_PARTY_LICENSES.txt">')
  .replace('<script type="module">/* module */</script>', '<script type="module" src="__ORIGIN__/' + js.fileName + '"></script>')
  .replace('<div id="status"', '<a id="fallback" href="__ORIGIN__/palletizer.html" target="_blank" rel="noopener noreferrer" hidden>Open standalone replay</a><div id="status"')
if (template.includes('/* module */') || !template.includes('name="oip-recording"')) throw Error('Unexpected viewer template')
writeFileSync(join(dir, 'widget.json'), JSON.stringify({ files, parts, stats, template, version: hash(template), build: appVersion }))
console.log('Built OIP widget', Buffer.byteLength(template), 'bytes,', Object.keys(parts).length, 'selectable parts')
