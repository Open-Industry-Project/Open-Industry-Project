// A client of the live link in one file (docs/live-link.md): prints what the open editor is running and its values as
// they change. Uses nothing but Node, and imports nothing of the app, as any other client would. Copy it freely.
//
//   OIP_LIVE=<connection> node scripts/live-link-client.mjs [--source <file>] [--names <file.json> | name ...]
//   OIP_LIVE_TOKEN=<token> node scripts/live-link-client.mjs [--url http://127.0.0.1:5190] [--names <file.json> | name ...]
//
// The connection is what Settings > Live link copies: the address, then the token after a #. With no names it watches
// every listed variable. Use a JSON array of names for long lists. `--source` names the program file to check, as a client
// that draws values over source must.
/* global process, console, fetch, TextDecoder */

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export function streamOptions(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { url: { type: 'string' }, source: { type: 'string' }, names: { type: 'string', multiple: true } },
  })
  let names = positionals
  if (values.names) {
    if (positionals.length || values.names.length !== 1) throw new Error('Give one --names file or list names on the command line')
    names = JSON.parse(readFileSync(values.names[0], 'utf8').replace(/^\uFEFF/, ''))
    if (!Array.isArray(names) || !names.length) throw new Error('--names expects a nonempty JSON array of names')
  }
  if (names.length > 20_000 || names.some(n => typeof n !== 'string' || !n || Buffer.byteLength(n) > 1000)) {
    throw new Error('Give at most 20,000 nonempty variable names of up to 1,000 UTF-8 bytes each')
  }
  const body = JSON.stringify(names.length ? { names } : { all: true })
  if (Buffer.byteLength(body) > 1 << 20) throw new Error('Stream request exceeds 1 MiB')
  return { url: values.url, source: values.source, body }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let options
  try {
    options = streamOptions(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exit(2)
  }
  const [connectionUrl, connectionToken] = (process.env.OIP_LIVE ?? '').split('#')
  const url = options.url ?? (connectionUrl || 'http://127.0.0.1:5190')
  const sourceFile = options.source
  const source = sourceFile ? createHash('sha256').update(readFileSync(sourceFile)).digest('hex') : null
  const token = process.env.OIP_LIVE_TOKEN ?? connectionToken
  if (!token) {
    console.error('set OIP_LIVE to the connection Settings > Live link copies, or OIP_LIVE_TOKEN to its token')
    process.exit(2)
  }

  const res = await fetch(`${url}/v1/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: options.body,
  })
  if (!res.ok) {
    console.error(`${res.status}: ${(await res.json()).error}`)
    process.exit(1)
  }

  const on = {
    hello(h) {
      if (h.oip !== 1) {
        console.error(`this client is for version 1, and the app speaks ${h.oip}`)
        process.exit(1)
      }
      if (!h.program) return console.log('nothing is running')
      console.log(`running a ${h.program.kind} of ${h.program.variables} variables`)
      if (source !== null) console.log(h.program.source === source ? `it is ${sourceFile}` : `it is NOT ${sourceFile}: its values are not shown over it`)
    },
    state: (s) => console.log(s.fault ? `fault: ${s.fault}` : s.running ? (s.paused ? 'paused' : `running at ${s.speed}x`) : 'stopped'),
    values(m) {
      for (const [name, v] of Object.entries(m.values)) console.log(`${m.time.toFixed(2).padStart(9)} s  ${name} = ${v}`)
    },
    missing: (m) => console.log(`not in this program: ${m.names.join(', ')}`),
    error(m) {
      console.error(m.error)
      process.exitCode = 1
    },
  }

  // an event is lines up to an empty one; a line that starts with a colon keeps the stream open and says nothing
  let text = ''
  const decoder = new TextDecoder()
  for await (const chunk of res.body) {
    text += decoder.decode(chunk, { stream: true })
    for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
      const lines = text.slice(0, end).split('\n')
      text = text.slice(end + 2)
      const field = (name) => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2)
      const name = field('event')
      if (name && on[name]) on[name](JSON.parse(field('data')))
    }
  }
}
