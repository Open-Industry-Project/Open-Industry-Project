#!/usr/bin/env node
// What this engine holds in every variable of every corpus case, after every scan, as JSON on stdout.
//
// The external oracles hold a compiler to a case's goldens, and a golden names only the variables its author
// thought to check. A variable no golden names was compared with nothing: a FOR variable read 3 here and 4 on
// every compiler asked, for as long as no case listed one. The oracles read this image and compare each value the
// compiler's own program also holds (scripts/oracle-matiec.mjs `diffImage`): a variable, an array's element, a
// structure's field, a block instance's member.
//
// Run by those scripts as a child process, because it loads the engine itself. The engine's sources import each
// other without extensions and use syntax plain type stripping refuses, so this needs a resolve hook and
// `--experimental-transform-types`; the corpus and the shape modules the oracles import need neither.
//
// Usage: node --experimental-transform-types scripts/lib/engine-image.mjs > image.json

import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.endsWith('?raw') || spec.endsWith('?url')) {
      const q = spec.slice(-4)
      const target = new URL(spec.slice(0, -4), ctx.parentURL)
      return { url: target.href + q, shortCircuit: true }
    }
    if (spec.startsWith('.') && !/\.(m?[jt]sx?|json|wasm)$/.test(spec)) {
      for (const ext of ['.ts', '/index.ts']) {
        if (existsSync(fileURLToPath(new URL(spec + ext, ctx.parentURL)))) return next(spec + ext, ctx)
      }
    }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.endsWith('?raw')) {
      const text = readFileSync(fileURLToPath(url.slice(0, -4)), 'utf8')
      return { format: 'module', source: `export default ${JSON.stringify(text)}\n`, shortCircuit: true }
    }
    if (url.endsWith('?url')) {
      return { format: 'module', source: `export default ${JSON.stringify(url.slice(0, -4))}\n`, shortCircuit: true }
    }
    return next(url, ctx)
  },
})

const { CONFORMANCE_CASES } = await import('../../src/plc/conformanceCases.ts')
const { compile } = await import('../../src/plc/compile.ts')
const { installCompiler } = await import('../../src/plc/rustCompiler.ts')
const { wasmCompiler } = await import('../../src/plc/rustCompilerWasm.ts')
const { TaskScheduler } = await import('../../src/plc/scanEngine.ts')

installCompiler(wasmCompiler())

/** The types a compiler's driver can print and a number or a string here can be held to. An enumeration is held as
 *  its member's number, which is what a compiler's own enumeration prints as. */
const ELEMENTARY = new Set(['ENUM', 'BOOL', 'SINT', 'INT', 'DINT', 'LINT', 'USINT', 'UINT', 'UDINT', 'ULINT', 'REAL', 'LREAL', 'BYTE', 'WORD', 'DWORD', 'LWORD', 'TIME', 'DATE', 'TOD', 'DT', 'STRING'])

/**
 * What a standard block instance holds that no table lists (CompiledProgram.blockState), under the names a compiler's
 * own block has for it. The inputs it keeps go by their own names. Of its private state, only what has one meaning
 * on both sides is given: an edge's memory, which the library's trigger calls M, and a timer's last IN, which it
 * calls PREV_IN. A timer's running flag and start time have no counterpart of one meaning there, so they are left out.
 */
function blockValues(state) {
  const out = {}
  for (const [inst, s] of Object.entries(state ?? {})) {
    for (const [name, v] of Object.entries(s.kept)) out[`${inst}.${name}`] = v
    if (s.block === 'R_TRIG') out[`${inst}.M`] = s.kept.CLK
    if (s.block === 'F_TRIG') out[`${inst}.M`] = !s.kept.CLK
    if (s.block === 'TON' || s.block === 'TOF' || s.block === 'TP') out[`${inst}.PREV_IN`] = s.kept.IN
  }
  return out
}

/** A value as JSON carries it: a number that is not finite as its name. */
const plain = (v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v)

const out = {}
for (const c of CONFORMANCE_CASES) {
  if (c.rejects || c.oracle?.skip) continue
  try {
    const p = compile(c.src)
    // as conformance.test.ts runs a case: a CONFIGURATION's tasks under the scheduler the sim uses
    const sched = p.tasks.length > 0 ? new TaskScheduler({ tasks: p.tasks, tick: (dt) => p.scan(dt), tickTask: (i, dt, release) => p.scanTask(i, dt, release), taskRan: p.taskRan }, { maxCatchUp: 64 }) : null
    // A value's type where the engine tells it, and null for what only `deepMemory` lists (a block's own variables
    // and inputs): the oracle reads that one by the type the compiler declares. A type the engine does tell and no
    // driver prints (an enumeration) is left out.
    const told = p.memoryTypes
    const types = {}
    for (const k of Object.keys(p.deepMemory)) if (told[k] === undefined) types[k] = null
    for (const k of Object.keys(blockValues(p.blockState))) types[k] = null
    for (const [k, t] of Object.entries(told)) if (ELEMENTARY.has(t)) types[k] = t
    const steps = []
    for (const step of c.steps) {
      if (step.throws) break
      for (const [k, v] of Object.entries(step.in ?? {})) p.setInput(k, v)
      const dt = step.dt ?? 0.1
      if (sched) sched.advance(dt)
      else p.scan(dt)
      const memory = p.memory
      const deep = p.deepMemory
      const blocks = blockValues(p.blockState)
      const image = {}
      for (const k of Object.keys(types)) image[k] = plain(k in memory ? memory[k] : k in deep ? deep[k] : blocks[k])
      steps.push(image)
    }
    out[c.name] = { types, steps }
  } catch (e) {
    out[c.name] = { error: String(e?.message ?? e) }
  }
}
process.stdout.write(JSON.stringify(out))
