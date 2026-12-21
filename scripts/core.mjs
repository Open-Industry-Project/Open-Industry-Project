// One reply per line. Paths are granted by the person starting the process.
// A request can supply a document but can never read or write a host path.
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { openCore } from './lib/core.mjs'

function binary(_key, value) {
  if (!ArrayBuffer.isView(value)) return value
  const data = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return { type: value.constructor.name, base64: data.toString('base64') }
}

async function send(value) {
  if (!process.stdout.write(JSON.stringify(value, binary) + '\n')) await once(process.stdout, 'drain')
}

function failure(error, code) {
  return { ok: false, error: { code, message: error.message }, elapsedMs: 0 }
}

async function main() {
  const [target, ...rest] = process.argv.slice(2)
  if (rest.length || target?.startsWith('-') && target !== '--schema') {
    console.error('usage: npm run --silent core -- [project-folder | project.oip | --schema]')
    process.exitCode = 2
    return
  }
  const api = await openCore()
  try {
    if (target === '--schema') {
      const reply = await api.request({ op: 'capabilities' })
      if (!reply.ok) throw Error(reply.error.message)
      return await send(reply.value.schema)
    }
    if (target) {
      const opened = await api.openPath(target)
      await send(opened)
      if (!opened.ok) {
        process.exitCode = 3
        return
      }
    }
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    for await (const line of lines) {
      if (!line.trim()) continue
      let data
      try { data = JSON.parse(line.replace(/^\uFEFF/, '')) } catch (error) {
        await send(failure(error, 'invalid_json'))
        continue
      }
      if (!Array.isArray(data)) await send(await api.dispatch(data))
      else {
        const replies = []
        for (const request of data) replies.push(await api.dispatch(request))
        await send(replies)
      }
    }
  } finally {
    await api.dispose()
  }
}

try { await main() } catch (error) {
  await send(failure(error, 'host_failed'))
  process.exitCode = 3
}
