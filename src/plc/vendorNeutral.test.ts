import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// A PLC or a compiler that runs in the app conforms to the app's own interface (docs/controller-module.md, AGENTS.md
// "Vendor boundary"). What adapts one to it lives outside this repository, so nothing of any one of them is in it.

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const DIRS = ['src', 'docs', 'scripts', 'e2e', 'examples', 'public', 'apps/native']
const TEXT = /\.(ts|tsx|mjs|cjs|js|md|json|html|css|c|h|rs|st|ld|sfc|fbd)$/
const SKIP = /(^|[\\/])(node_modules|release|target|vendor|out|shots|dist)([\\/]|$)|[\\/](_dbg-|_tmp-|_probe-|_repro-|_diag)/

// The names are put together here so this file does not hold them. A compiler's runtime contract shows as a prefix on
// its exported names, which a word beside it would not be.
const NAMES = [['pl', 'cc']].map((p) => p.join(''))
const namesOne = (text: string): string | null => {
  for (const n of NAMES) if (new RegExp(`(^|[^A-Za-z0-9])${n}([^A-Za-z0-9]|$)`, 'm').test(text)) return n
  return null
}

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const at = join(dir, e.name)
    if (SKIP.test(at.slice(ROOT.length))) continue
    if (e.isDirectory()) yield* files(at)
    else yield at
  }
}
const all = [...DIRS.flatMap((d) => [...files(join(ROOT, d))]), ...['AGENTS.md', 'README.md', 'package.json', 'THIRD_PARTY_NOTICES.md'].map((f) => join(ROOT, f))]

describe('no interface but our own', () => {
  it('finds a name where there is one, and not in a word that only holds its letters', () => {
    const [n] = NAMES
    for (const bad of [`${n}_init`, `the ${n} compiler`, `'${n}'`, `${n}`, `@${n}/x`, `${n}.toml`]) expect(namesOne(bad), bad).toBe(n)
    for (const fine of ['plcCommanded', 'setJointPlcControl', 'PlcConnections', 'plc_count']) expect(namesOne(fine), fine).toBeNull()
    expect(all.length).toBeGreaterThan(500)
  })

  it('calls no task by the word one vendor calls it', () => {
    const word = ['contin', 'uous'].join('')
    const said = new RegExp(`${word}(ly)? (task|program)|task[^.\\n]{0,30} ${word}|runs? (it )?${word}ly|kind\\W{1,4}${word}`, 'i')
    for (const bad of [`a ${word} task`, `${word} programs`, `it runs ${word}ly`, `kind: '${word}'`, `"kind": "${word}"`]) expect(said.test(bad), bad).toBe(true)
    // the module reader's test refuses it by name
    const files = all.filter((f) => TEXT.test(f) && /[\\/](plc|docs|guides)[\\/]|PlcPanel|WatchPanel|CompiledProgram|Organizer/.test(f) && !f.endsWith('moduleProgram.test.ts'))
    expect(files.filter((f) => said.test(readFileSync(f, 'utf8')))).toEqual([])
    expect(files.length).toBeGreaterThan(100)
  })

  it('no file names one', () => {
    expect(all.filter((f) => TEXT.test(f) && namesOne(readFileSync(f, 'utf8')) !== null)).toEqual([])
  })

  it('no file is a compiled program or a vendor project', () => {
    // (public/ and node packages carry WebAssembly the app is built from; a controller module is never among them)
    const found = all.filter((f) => /\.(l5x|acd|project|plcproj|tcpou|ap\d\d)$/i.test(f) || (/\.wasm$/i.test(f) && !/[\\/]public[\\/]/.test(f)))
    expect(found).toEqual([])
  })
})
