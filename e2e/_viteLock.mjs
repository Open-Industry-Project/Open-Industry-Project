// The dev server already running in this checkout, read from vite's command lock.
//
// Vite refuses a second `vite` dev server for one project ("Found another Vite dev process for this project ... Pass
// --bypass-lock"), because two servers write the same dependency cache under node_modules/.vite. Each running server
// records itself in node_modules/.vite/lock/<hash>.json: its command, root, process id and URLs. A script that needs a
// server reads that record, and attaches to the running one or says which one is in the way.
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const LOCK_DIR = join(repo, 'node_modules', '.vite', 'lock')

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
// Windows paths compare without case: vite writes the root as the process saw it
const sameRoot = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

/** the running `vite` dev server of this checkout: { url, port, pid }, or null when there is none */
export function runningDevServer() {
  let files
  try {
    files = readdirSync(LOCK_DIR).filter((f) => f.endsWith('.json'))
  } catch {
    return null
  }
  for (const f of files) {
    let r
    try {
      r = JSON.parse(readFileSync(join(LOCK_DIR, f), 'utf8'))
    } catch {
      continue
    }
    if (r?.command !== 'dev' || typeof r.root !== 'string' || !sameRoot(resolve(r.root), repo) || !Number.isInteger(r.pid) || !alive(r.pid)) continue
    const url = r.urls?.local?.[0]
    const port = url ? Number(new URL(url).port) : NaN
    if (Number.isInteger(port) && port > 0) return { url, port, pid: r.pid }
  }
  return null
}
