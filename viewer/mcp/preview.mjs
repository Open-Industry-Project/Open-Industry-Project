// Explicit, temporary public preview of the packaged demo. No editor or file server.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { startViewerServer } from './server.mjs'

const lifetime = 60 * 60 * 1000
let tunnel
let demo
let timer
const stop = () => tunnel?.kill()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop)

async function publish(local) {
  const executable = process.argv[2] || 'cloudflared'
  tunnel = spawn(executable, ['tunnel', '--no-autoupdate', '--url', local], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  })
  const lines = createInterface({ input: tunnel.stderr })
  const deadline = setTimeout(stop, 45000)
  try {
    return await new Promise((resolve, reject) => {
      tunnel.once('error', reject)
      tunnel.once('exit', () => reject(Error('Could not start the temporary HTTPS preview')))
      lines.on('line', line => {
        const url = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/)
        if (url) resolve(url[0])
        else if (/\b(ERR|WRN)\b/.test(line)) console.error(line)
      })
    })
  } finally {
    clearTimeout(deadline)
  }
}

try {
  demo = await startViewerServer({ port: 0, publish })
  timer = setTimeout(stop, lifetime)
  console.log('Standalone replay', new URL('/', demo.url).href)
  console.log('Read-only MCP endpoint', demo.url)
  console.log('Preview ends', new Date(Date.now() + lifetime).toISOString())
  if (tunnel.exitCode === null && tunnel.signalCode === null) await once(tunnel, 'exit')
} finally {
  clearTimeout(timer)
  stop()
  await demo?.close()
}
