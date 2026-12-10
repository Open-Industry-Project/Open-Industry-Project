import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { TypedUnsupported } from './typed/layout'
import { setScanEngine } from './walker'

// The walker (walker.ts) is the reference the typed engine is tested against. No program a person runs is built on
// it, so nothing outside the tests loads it, except where the page asks for it by name.

const SRC = fileURLToPath(new URL('..', import.meta.url))

/** The only source files that may load the walker, and how. */
const ALLOWED: Record<string, 'static' | 'dynamic'> = {
  // the oracle: test support, imported by specs only
  'plc/scanEngineOracle.ts': 'static',
  // ?plcengine=walker, loaded when the page asks for it
  'sim/worker.ts': 'dynamic',
}

function* files(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const at = join(dir, e.name)
    if (e.isDirectory()) yield* files(at)
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) yield at
  }
}

describe('the walker is a reference, not an engine a program runs on', () => {
  it('is loaded by the oracle and the ?plcengine=walker switch only', () => {
    const found: Record<string, string> = {}
    let read = 0
    for (const at of files(SRC)) {
      read++
      const text = readFileSync(at, 'utf8')
      const name = at.slice(SRC.length).replace(/\\/g, '/')
      if (/\bfrom\s+'[^']*\/walker'/.test(text)) found[name] = 'static'
      else if (/\bimport\(\s*'[^']*\/walker'\s*\)/.test(text)) found[name] = 'dynamic'
    }
    expect(read).toBeGreaterThan(500)
    expect(found).toEqual(ALLOWED)
  })

  it('compile builds on the typed engine unless a test asks for the walker', () => {
    const src = 'VAR n : DINT; END_VAR\nn := n + 1;'
    // only the typed engine's memory is one buffer, so only it has a plan of where the watch's values are
    expect(compile(src).watchPlan?.()).not.toBeNull()
    const was = setScanEngine('walker')
    try {
      expect(compile(src).watchPlan?.()).toBeNull()
    } finally {
      setScanEngine(was)
    }
    expect(compile(src).watchPlan?.()).not.toBeNull()
  })

  it('a construct the typed engine refuses is an error that names it', () => {
    const e = new TypedUnsupported('a thing')
    expect(e.message).toBe('the PLC engine does not run a thing yet')
    expect(e.what).toBe('a thing')
  })
})
