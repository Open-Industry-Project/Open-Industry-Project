// Test and audit support for the typed PLC engine. The conformance corpus and
// expression fuzzer supply independent expected values for program semantics.

import { isStringType, StError, TypedUnsupported } from './types'
import { compile } from './compile'
import { identKey } from './program'
import { TaskScheduler } from './scanEngine'
import { is64, isInt, tagOfBig, wrap, wrap64 } from './runtime'
import type { CompiledProgram, ScalarType, TagValue } from './types'

type Memory = Readonly<Record<string, TagValue>>

export interface ScanStep {
  /** Inputs written before the scan. */
  in?: Memory
  /** Seconds the scan or task scheduler advances. */
  dt: number
  /** Exact results to check at this step, including elements and block members. */
  expect?: Memory
}

export interface ScanOptions {
  between?: (i: number, keys: readonly string[], memory: Memory) => Record<string, TagValue>
  /** Replace the complete set of forces before each scan. */
  forces?: (i: number, memory: Memory) => Record<string, TagValue>
  maxDiffs?: number
}

export interface ScanResult {
  diffs: string[]
  scans: number
  /** Values actually checked against their declarations across completed steps. */
  checked: number
  /** Stored forces checked through completed steps. */
  held: number
  /** A compile error has zero scans. A scan fault includes the faulting step. */
  fault: string | null
  refused?: string
}

export function declaredTypes(program: CompiledProgram): Record<string, string> {
  return program.declaredTypes ? program.declaredTypes() : { ...program.memoryTypes }
}

/** A bit force constrains just that bit, even if the rest of the word changes. */
function forcedValue(memory: Memory, name: string, names: ReadonlyMap<string, string>): TagValue | undefined {
  const bit = /\.(\d+)$/.exec(name)
  const key = bit ? name.slice(0, bit.index) : name
  const value = memory[names.get(identKey(key)) ?? key]
  return bit && value !== undefined ? (BigInt(value) & (1n << BigInt(bit[1]!))) !== 0n : value
}

/** Run one typed controller and report storage, force and expectation violations. */
export function checkScans(src: string, steps: readonly ScanStep[], opts: ScanOptions = {}): ScanResult {
  const max = opts.maxDiffs ?? 8
  const result: ScanResult = { diffs: [], scans: 0, checked: 0, held: 0, fault: null }
  let program: CompiledProgram
  try {
    program = compile(src)
  } catch (e) {
    if (e instanceof TypedUnsupported) {
      result.refused = e.message
      result.diffs.push(`compile: ${e.message}`)
    } else {
      result.fault = e instanceof Error ? e.message : String(e)
    }
    return result
  }
  const scheduler = program.tasks.length ? new TaskScheduler({
    tasks: program.tasks, tick: (dt) => program.scan(dt),
    tickTask: (i, dt, release) => program.scanTask(i, dt, release), taskRan: program.taskRan,
  }, { maxCatchUp: 64 }) : null
  const types = Object.entries(declaredTypes(program))
  const names = opts.forces && new Map(types.map(([key]) => [identKey(key), key]))
  const { diffs } = result
  for (const [i, step] of steps.entries()) {
    if (diffs.length >= max) break
    for (const [k, v] of Object.entries(step.in ?? {})) program.setInput(k, v)
    const forces = opts.forces?.(i, program.deepMemory)
    const accepted = forces && program.hold!(forces)
    if (accepted) program.applyHeld!()
    // Compare with the coerced value, including wrapped integers and rounded REALs.
    const before = accepted?.size ? program.deepMemory : undefined
    result.scans++
    try {
      if (scheduler) scheduler.advance(step.dt)
      else program.scan(step.dt)
    } catch (e) {
      result.fault = e instanceof Error ? e.message : String(e)
      break
    }
    const memory = program.deepMemory
    if (accepted && before && names) {
      // Reapplying forces first would hide a write that escaped the held body.
      for (const name of accepted) {
        const expected = forcedValue(before, name, names)
        if (expected === undefined) continue // standard block inputs are supplied at call time
        const actual = forcedValue(memory, name, names)
        result.held++
        if (!Object.is(actual, expected)) diffs.push(`scan ${i}: forced '${name}' changed from ${String(expected)} to ${String(actual)}`)
        if (diffs.length >= max) break
      }
      program.applyHeld!()
    }
    for (const [key, type] of types) {
      if (diffs.length >= max) break
      const value = memory[key]
      if (value === undefined) continue // configuration aliases exist only in the public table
      result.checked++
      if (!inForm(type, value)) diffs.push(`scan ${i}: '${key}' is declared ${type} but holds ${typeof value} ${String(value)}`)
    }
    if (step.expect) {
      const watch = program.watch
      for (const [key, expected] of Object.entries(step.expect)) {
        if (diffs.length >= max) break
        const actual = key in watch ? watch[key] : program.get(key) ?? memory[key]
        if (!Object.is(actual, expected)) diffs.push(`scan ${i}: '${key}' expected ${String(expected)}, got ${String(actual)}`)
      }
    }
    if (opts.between) {
      const values = program.memory
      for (const [k, v] of Object.entries(opts.between(i, Object.keys(values), values))) writeRandom(program, k, v)
    }
  }
  return result
}

/** Is `v` exactly what a store into a place of declared type `type` leaves there? A BOOL is a boolean and a STRING
 *  text; an integer (an enumeration is an INT) is a whole number its width keeps as it is; a REAL is a number single
 *  precision holds exactly (NaN included); the rest are numbers. */
export function inForm(type: string, v: TagValue): boolean {
  if (type === 'BOOL') return typeof v === 'boolean'
  if (isStringType(type)) return typeof v === 'string'
  // a 64-bit integer: a whole number in its type's range, as a surface carries one (types.ts TagValue) - a number
  // while a number holds it exactly, its decimal digits past that, never the other way round
  if (is64(type as ScalarType)) {
    if (typeof v === 'number' ? !Number.isSafeInteger(v) : typeof v !== 'string' || !/^-?[0-9]+$/.test(v)) return false
    const exact = BigInt(v)
    return wrap64(type as ScalarType, exact) === exact && Object.is(tagOfBig(exact), v)
  }
  if (typeof v !== 'number') return false
  const t = (type === 'ENUM' ? 'INT' : type) as ScalarType
  if (isInt(t)) return Object.is(wrap(t, v), v)
  if (t === 'REAL') return Object.is(Math.fround(v), v)
  return true
}

/** A small deterministic generator (an LCG), so a failing run is the same run next time. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0 || 1
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

/** Give a variable a value picked at random. A subrange refuses one outside its bounds and keeps what it has. */
export function writeRandom(program: Pick<CompiledProgram, 'setInput'>, name: string, value: TagValue): void {
  try {
    program.setInput(name, value)
  } catch (e) {
    if (!(e instanceof StError) || !/ is outside /.test(e.message)) throw e
  }
}

/** Writes for `between`: `count` variables picked at random, each given a value of its own kind. */
export function randomWrites(rand: () => number, count: number): NonNullable<ScanOptions['between']> {
  return (_i, keys, memory) => {
    const out: Record<string, TagValue> = {}
    if (keys.length === 0) return out
    for (let n = 0; n < count; n++) {
      const k = keys[Math.floor(rand() * keys.length)]!
      const v = memory[k]
      if (typeof v === 'boolean') out[k] = rand() < 0.5
      else if (typeof v === 'number') out[k] = Number.isInteger(v) ? Math.floor(rand() * 200) - 50 : Math.round((rand() * 200 - 50) * 1000) / 1000
      else if (typeof v === 'string') out[k] = rand() < 0.5 ? '' : 'abc'
    }
    return out
  }
}

/** Forces for `forces`: a few values picked at random, inside blocks too, changed every other scan and at times let go. */
export function randomForces(rand: () => number, count: number): NonNullable<ScanOptions['forces']> {
  let now: Record<string, TagValue> = {}
  return (i, memory) => {
    if (i % 2 === 1) return now
    now = {}
    if (i % 8 === 6) return now
    // (a place a generated program indexes with stays in its range: stFuzzGen.ts ixPlace)
    const keys = Object.keys(memory).filter((k) => !/(^|\.)gix/.test(k))
    for (let n = 0; n < count && keys.length > 0; n++) {
      let k = keys[Math.floor(rand() * keys.length)]!
      let v: TagValue = memory[k]!
      // a block's output names the block: at times one of its inputs is held instead
      const block = /^(.*)\.(Q|QU|QD|ET|CV|Q1)$/.exec(k)
      if (block && rand() < 0.6) {
        const inputs = ['IN', 'PT', 'CLK', 'CU', 'CD', 'R', 'LD', 'PV', 'S', 'S1', 'R1']
        k = `${block[1]}.${inputs[Math.floor(rand() * inputs.length)]!}`
        v = /PT|PV/.test(k) ? 1 : true
      } else if (typeof v === 'number' && rand() < 0.15) {
        k = `${k}.${Math.floor(rand() * 8)}`
        v = true
      }
      if (typeof v === 'boolean') now[k] = rand() < 0.5
      else if (typeof v === 'number') now[k] = Number.isInteger(v) ? Math.floor(rand() * 200) - 50 : Math.round((rand() * 200 - 50) * 1000) / 1000
      else now[k] = 'abc'
    }
    return now
  }
}
