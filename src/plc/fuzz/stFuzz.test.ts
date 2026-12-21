/// <reference types="node" />
// Seeded ST programs exercise stored forces and compare expression results
// with independent arithmetic in stExprRef.ts.
//
// CI runs a fixed set of seeds. Locally:
//   PLC_FUZZ_SEEDS=5000 npx vitest run src/plc/fuzz       more seeds (PLC_FUZZ_START=n moves the first one)
//   PLC_FUZZ_SEED=1234 npx vitest run src/plc/fuzz        replay one seed, printing its program

import { describe, expect, it } from 'vitest'
import { compile } from '../compile'
import { checkScans, randomForces, seeded, type ScanStep } from '../scanEngineOracle'
import { generateRefProgram } from './stExprRef'
import { generateProgram } from './stFuzzGen'

const env = (k: string): string | undefined => (typeof process !== 'undefined' ? process.env[k] : undefined)
const one = env('PLC_FUZZ_SEED')
const count = Number(env('PLC_FUZZ_SEEDS') ?? 250)
const forceCount = Number(env('PLC_FUZZ_SEEDS') ?? 50)
const start = Number(env('PLC_FUZZ_START') ?? 1)
const seeds = one !== undefined ? [Number(one)] : Array.from({ length: count }, (_, i) => start + i)
const forceSeeds = one !== undefined ? [Number(one)] : Array.from({ length: forceCount }, (_, i) => start + i)

const SCANS = 8
const steps: ScanStep[] = Array.from({ length: SCANS }, () => ({ dt: 0.05 }))

describe('seeded ST programs preserve stored forces through scans', () => {
  it(`${forceSeeds.length} seeded programs from seed ${forceSeeds[0]}`, () => {
    const failures: string[] = []
    let held = 0
    for (const seed of forceSeeds) {
      const { src } = generateProgram(seed)
      const more = [...steps, ...steps]
      // A held loop counter can trigger the watchdog, so allow it on a few seeds.
      const counters = new Set([...src.matchAll(/(?:FOR|WHILE|UNTIL) (\w+)/g)].map((m) => m[1]!.toUpperCase()))
      const random = randomForces(seeded(seed + 77), 1 + (seed % 4))
      const forces: typeof random = (i, memory) => Object.fromEntries(Object.entries(random(i, memory)).filter(([k]) => seed % 125 === 0 || !counters.has(k.split('.').find((x) => counters.has(x.toUpperCase()))?.toUpperCase() ?? '')))
      const r = checkScans(src, more, { forces })
      held += r.held
      if (r.diffs.length > 0) failures.push(`seed ${seed}: ${r.diffs[0]!}`)
    }
    expect(failures).toEqual([])
    if (one === undefined) expect(held).toBeGreaterThan(forceSeeds.length * 4) // not vacuous
  })
})

describe('reference fuzzing: random expressions hold the values IEC arithmetic gives them', () => {
  it(`${seeds.length} seeded programs from seed ${seeds[0]}`, () => {
    const failures: string[] = []
    let checked = 0
    for (const seed of seeds) {
      const { src, expect: want } = generateRefProgram(seed)
      if (one !== undefined) console.log(src)
      let got: Record<string, unknown> | undefined
      try {
        const p = compile(src)
        p.scan(0.1)
        got = p.memory
      } catch (e) {
        failures.push(`seed ${seed} (replay: PLC_FUZZ_SEED=${seed}): typed ${e instanceof Error ? e.message : String(e)}\n${src}`)
      }
      if (!got) continue
      const lines = src.split('\n')
      for (const [k, v] of Object.entries(want)) {
        checked++
        const c = got[k]
        if (Object.is(c, v)) continue
        const line = lines.find((l) => l.startsWith(`${k} := `)) ?? k
        const used = new Set(line.match(/\bq\d+\b/g) ?? [])
        const decls = lines.filter((l) => used.has(l.trim().split(' ')[0]!))
        failures.push(`seed ${seed} (replay: PLC_FUZZ_SEED=${seed}): ${line}\n  expected ${String(v)}, typed ${String(c)}\n${decls.join('\n')}`)
      }
    }
    expect(failures.join('\n\n')).toBe('')
    expect(checked).toBeGreaterThan(seeds.length * 10)
  }, 600_000)
})
