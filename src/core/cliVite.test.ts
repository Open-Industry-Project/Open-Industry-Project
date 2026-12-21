/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// A CLI or gate that loads modules through vite starts it with scripts/lib/cliVite.mjs, which fixes the server
// settings (no HMR port, no file watching). Importing vite's own createServer would bring those back. vite's build
// (eager-census) is not a server and may be imported directly.

const repo = resolve(__dirname, '../..')
const helper = 'scripts/lib/cliVite.mjs'

function scripts(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(join(repo, dir), { withFileTypes: true })) {
    const rel = `${dir}/${ent.name}`
    if (ent.isDirectory()) {
      if (ent.name !== 'node_modules' && ent.name !== 'out' && ent.name !== 'target' && ent.name !== 'dist') scripts(rel, out)
    } else if (/\.(mjs|js|cjs)$/.test(ent.name) && !ent.name.startsWith('_dbg-')) out.push(rel)
  }
  return out
}

describe('vite in CLIs and gates', () => {
  it('is started only through cliVite.mjs', () => {
    const direct = [...scripts('scripts'), ...scripts('e2e')]
      .filter((f) => f !== helper)
      .filter((f) => /import \{[^}]*createServer[^}]*\} from ['"]vite['"]|\{[^}]*createServer[^}]*\} = await import\(['"]vite['"]\)|middlewareMode/.test(readFileSync(join(repo, f), 'utf8')))
    expect(direct).toEqual([])
  })
})
