// A single bundled demo. This server has no connection to the desktop editor.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { extname } from 'node:path'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node'
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'

const dir = new URL('../../dist-viewer/mcp/', import.meta.url)
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
  '.gz': 'application/gzip', '.txt': 'text/plain; charset=utf-8',
}

function makeApp({ template, stats, parts, version, build }, origin) {
  const app = new McpServer({ name: 'oip-palletizer', version: build ?? version })
  const uri = 'ui://oip/palletizer-' + version + '.html'
  const modes = ['inline', 'fullscreen']
  const meta = {
    ui: {
      prefersBorder: true, availableDisplayModes: modes,
      csp: { connectDomains: [origin], resourceDomains: [origin] },
    },
    'openai/ui': { availableDisplayModes: modes },
    'openai/widgetDescription': 'Interactive 3D playback of the Open Industry Project palletizer. Click equipment to share its ID and the current time with the conversation.',
  }
  registerAppResource(app, 'Palletizer replay', uri, { _meta: meta }, async () => ({
    contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: template.replaceAll('__ORIGIN__', origin), _meta: meta }],
  }))
  const time = z.number().min(0).max(stats.duration).describe('Seconds into the clip. The clip begins at simulation second ' + stats.start + '.')
  const view = z.enum(['home', 'top'])
  const partId = z.string().min(1).max(100).describe('Optional equipment ID from a viewer selection.')
  registerAppTool(app, 'show_palletizer', {
    title: 'Show palletizer replay',
    description: 'Show the recorded Open Industry Project palletizing demo in an interactive 3D viewer. Start at a clip time, show an overhead view, or highlight a previously selected part. This fixed recording cannot operate equipment or change a project.',
    inputSchema: z.strictObject({ timeSeconds: time.optional(), view: view.optional(), partId: partId.optional() }),
    outputSchema: z.object({
      timeSeconds: time, view, partId: partId.optional(), name: z.string().optional(),
      simulationTime: z.number(), duration: z.number(), firstPick: z.number(), firstPlace: z.number(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: uri },
      'openai/toolInvocation/invoking': 'Opening the palletizer',
      'openai/toolInvocation/invoked': 'Palletizer replay ready',
    },
  }, async ({ timeSeconds = 0, view = 'home', partId }) => {
    if (partId && !Object.hasOwn(parts, partId)) {
      return { isError: true, content: [{ type: 'text', text: 'Unknown equipment ID. Choose an ID from the palletizer replay.' }] }
    }
    const structuredContent = {
      timeSeconds, view, ...(partId && { partId, name: parts[partId] }),
      simulationTime: stats.start + timeSeconds, duration: stats.duration,
      firstPick: stats.pick, firstPlace: stats.place,
    }
    return {
      structuredContent,
      content: [{ type: 'text', text: 'Palletizer replay at ' + timeSeconds + ' s of ' + stats.duration + ' s' +
        (partId ? ', highlighting ' + parts[partId] + ' (' + partId + ')' : '') + '. Standalone replay: ' + origin + '/palletizer.html' }],
    }
  })
  return app
}

export async function startViewerServer({ port = 5198, publicOrigin, publish } = {}) {
  const manifest = JSON.parse(readFileSync(new URL('widget.json', dir), 'utf8'))
  const assets = new Map()
  for (const file of manifest.files) {
    const type = mime[extname(file)]
    if (!type || !/^(assets\/)?[a-zA-Z0-9._-]+$/.test(file)) throw Error('Invalid viewer asset')
    assets.set('/' + file, { type, bytes: readFileSync(new URL(file, dir)) })
  }
  // Reserve the port before opening a tunnel. Its assigned hostname is also
  // the only remote origin in the component's asset policy.
  const waiting = (_, res) => res.writeHead(503).end()
  const server = createServer(waiting)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const local = 'http://127.0.0.1:' + server.address().port
  let remote
  try {
    const value = publish ? await publish(local) : publicOrigin
    if (value) {
      remote = new URL(value)
      if (remote.protocol !== 'https:' || remote.origin !== value) {
        throw Error('OIP_VIEWER_ORIGIN must be an HTTPS origin without a path or trailing slash')
      }
    }
  } catch (error) {
    server.close()
    throw error
  }
  const hostnames = ['127.0.0.1', 'localhost', ...(remote ? [remote.hostname] : [])]
  const host = hostHeaderValidation(hostnames)
  const origin = originValidation(hostnames)
  const base = remote?.origin || local
  const handler = createMcpHandler(() => makeApp(manifest, base), {
    responseMode: 'json', maxRequestBodySize: 65536,
  })
  const handle = toNodeHandler(handler)
  server.off('request', waiting)
  server.on('request', async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (!host(req, res)) return
    const path = req.url.split('?')[0]
    if (path === '/mcp') {
      if (!origin(req, res)) return
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end()
      try {
        await handle(req, res)
      } catch (error) {
        console.error('MCP request failed', error.message)
        if (!res.headersSent) res.writeHead(500)
        res.end()
      }
      return
    }
    const asset = assets.get(path === '/' ? '/palletizer.html' : path)
    if (!asset || !['GET', 'HEAD'].includes(req.method)) return res.writeHead(404).end()
    // The host renders the component on its own origin. Only the demo files are public.
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin',
      'Content-Type': asset.type, 'Content-Length': asset.bytes.length,
      'Cache-Control': path.startsWith('/assets/') ? 'public, max-age=86400, immutable' : 'no-cache',
    })
    res.end(req.method === 'HEAD' ? undefined : asset.bytes)
  })
  return {
    url: base + '/mcp',
    localUrl: local + '/mcp',
    async close() {
      await handler.close()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

if (import.meta.main) {
  const app = await startViewerServer({ port: Number(process.env.OIP_VIEWER_PORT ?? 5198), publicOrigin: process.env.OIP_VIEWER_ORIGIN })
  console.log('OIP demo MCP endpoint', app.url)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close())
}
