// The copy around a scan (LocalPlcLink.cycle): inputs stored before it, outputs read after it.
//
// The link stores an input as the number its value is stored as, and holds the outputs' stored numbers against the
// scan before (TagPort.cell). What that must do is what storing each input through its handle and reading each output
// through its handle does, which `Plain` below does on a second copy of the program. Every program of the conformance
// corpus is run on both, with every variable a scene could wire bound as an input or an output, values of every kind
// handed in, several scans on the same inputs, and variables overwritten between scans. After each scan the two must
// hold the same things and hand back the same table, and the link's table must be a new object exactly when Plain's
// values changed.

import { describe, expect, it } from 'vitest'
import { CONFORMANCE_CASES } from '../conformanceCases'
import { compile } from '../compile'
import { randomWrites, writeRandom, seeded } from '../scanEngineOracle'
import type { CompiledProgram, TagValue } from '../types'
import { LocalPlcLink, type WiredBindings } from './plcLink'
import { bindPorts } from './portBindings'

const hash = (s: string): number => [...s].reduce((h, ch) => (Math.imul(h, 31) + ch.charCodeAt(0)) | 0, 7)

/** Everything a program holds, as text: a NaN and a negative zero are told from a null and a zero. */
const held = (p: CompiledProgram): string =>
  Object.entries(p.deepMemory)
    .map(([k, v]) => `${k}=${Object.is(v, -0) ? '-0' : String(v)}`)
    .join('\n')
const shown = (t: Readonly<Record<string, TagValue>>): string =>
  Object.entries(t)
    .map(([k, v]) => `${k}=${Object.is(v, -0) ? '-0' : String(v)}`)
    .join('\n')

/** The copy as it is defined: every input given a value stored through its handle, in order, and every output read
 *  through its handle. */
class Plain {
  #last: Record<string, TagValue> = {}
  constructor(
    readonly prog: CompiledProgram,
    private readonly names: { inputs: readonly string[]; outputs: readonly string[]; aliases: ReadonlyMap<string, string> },
  ) {}
  #port(name: string) {
    return this.prog.port(this.names.aliases.get(name) ?? name)
  }
  /** the outputs after `scan`, and whether any differs from the scan before */
  cycle(inputs: Readonly<Record<string, TagValue>>, scan: (p: CompiledProgram) => void): { out: Record<string, TagValue>; changed: boolean } {
    for (const n of this.names.inputs) {
      const v = inputs[n]
      if (v !== undefined) this.#port(n).set(v)
    }
    scan(this.prog)
    const out: Record<string, TagValue> = {}
    for (const n of this.names.outputs) {
      const v = this.#port(n).get()
      if (v !== undefined) out[n] = v
    }
    const changed = shown(out) !== shown(this.#last)
    this.#last = out
    return { out, changed }
  }
}

/** A value of the variable's kind, some of them ones a store has to change: out of range, a fraction, a signed zero. */
function valueFor(type: string | undefined, rand: () => number): TagValue {
  const r = rand()
  if (type === 'BOOL') return r < 0.5
  if (type === 'STRING') return r < 0.3 ? '' : r < 0.6 ? 'abc' : 'a longer text than most places hold'
  if (type === 'REAL' || type === 'LREAL') return r < 0.1 ? -0 : r < 0.2 ? 0 : r < 0.25 ? NaN : (rand() - 0.5) * 1e6
  if (r < 0.1) return 70000.6
  if (r < 0.2) return -40000
  if (r < 0.3) return 2.5
  return Math.floor(rand() * 300) - 100
}

/** The differences between the link and Plain over `src`, worded. */
function copyDiffs(name: string, src: string, steps: readonly { in?: Record<string, TagValue>; dt: number }[]): { diffs: string[]; cells: number; scans: number } {
  const rand = seeded(hash(name))
  const declared = new LocalPlcLink(src)
  // every other variable a scene could wire: one in three an input, the rest outputs
  const free = declared.bindable.filter((n) => !declared.inputs.includes(n) && !declared.outputs.includes(n))
  const wired: WiredBindings = { inputs: free.filter((_, i) => i % 3 === 0), outputs: free.filter((_, i) => i % 3 !== 0) }
  const link = new LocalPlcLink(src, wired)
  const prog = (link as unknown as { prog: CompiledProgram }).prog
  const plain = new Plain(compile(src), { inputs: link.inputs, outputs: link.outputs, aliases: link.aliases })
  const cells = [...link.inputs, ...link.outputs].filter((n) => prog.port(link.aliases.get(n) ?? n).cell !== undefined).length
  const between = randomWrites(rand, 3)
  const diffs: string[] = []
  let rev = 0
  let scans = 0
  let lastOut: Record<string, TagValue> | null = null
  const tasks = prog.tasks.length
  for (let i = 0; i < steps.length && diffs.length === 0; i++) {
    // a step's inputs: the case's own, and a value for most of the bound ones
    const inputs: Record<string, TagValue> = { ...steps[i]!.in }
    for (const n of link.inputs) if (rand() < 0.8) inputs[n] = valueFor(link.varInfo(n)?.type, rand)
    rev++
    for (let k = 0; k < 3 && diffs.length === 0; k++) {
      const task = tasks > 0 ? (scans % tasks) : -1
      let got: Record<string, TagValue> | string
      let want: { out: Record<string, TagValue>; changed: boolean } | string
      try {
        // (every third step is handed in without the number that says the inputs are the same)
        got = task < 0 ? link.step(inputs, steps[i]!.dt, i % 3 === 2 ? undefined : rev) : link.stepTask(task, inputs, steps[i]!.dt, i % 3 === 2 ? undefined : rev)
      } catch (e) {
        got = `fault: ${e instanceof Error ? e.message : String(e)}`
      }
      try {
        want = plain.cycle(inputs, (p) => (task < 0 ? p.scan(steps[i]!.dt) : p.scanTask(task, steps[i]!.dt)))
      } catch (e) {
        want = `fault: ${e instanceof Error ? e.message : String(e)}`
      }
      scans++
      const at = `${name}, step ${i} scan ${k}`
      if (typeof got === 'string' || typeof want === 'string') {
        if (got !== want) diffs.push(`${at}: the link ${typeof got === 'string' ? got : 'ran'}, plain ${typeof want === 'string' ? want : 'ran'}`)
        return { diffs, cells, scans }
      }
      if (shown(got) !== shown(want.out)) diffs.push(`${at}: the outputs differ`)
      else if (held(prog) !== held(plain.prog)) diffs.push(`${at}: the programs hold different things`)
      else if (lastOut !== null && (got !== lastOut) !== want.changed) diffs.push(`${at}: the table is ${got !== lastOut ? 'a new one though no output changed' : 'the last one though an output changed'}`)
      lastOut = got
      // variables overwritten between scans, inputs among them: the next scan stores its inputs over them
      const memory = prog.memory
      for (const [key, v] of Object.entries(between(scans, Object.keys(memory), memory))) {
        writeRandom(prog, key, v)
        writeRandom(plain.prog, key, v)
      }
    }
  }
  return { diffs, cells, scans }
}

describe('the copy around a scan does what storing and reading each variable through its handle does', () => {
  it('every case of the conformance corpus, everything wireable bound', () => {
    const cases = CONFORMANCE_CASES.filter((c) => !c.rejects)
    const diffs: string[] = []
    let cells = 0
    let scans = 0
    for (const c of cases) {
      const steps = [...c.steps.map((s) => ({ in: s.in, dt: s.dt ?? 0.1 })), ...Array.from({ length: 4 }, () => ({ dt: 0.1 }))]
      const r = copyDiffs(c.name, c.src, steps)
      diffs.push(...r.diffs)
      cells += r.cells
      scans += r.scans
    }
    expect(diffs).toEqual([])
    // not vacuous: variables were copied as numbers, over many scans
    expect(cells).toBeGreaterThan(300)
    expect(scans).toBeGreaterThan(2000)
  })

  const LINE = `VAR_INPUT
  Go : BOOL;
  Speed : REAL;
  Count : INT;
END_VAR
VAR_OUTPUT
  Run : BOOL;
  Out : REAL;
  Seen : INT;
END_VAR
Run := Go;
Out := Speed;
Seen := Count;
Go := FALSE;
Count := 0;
`

  it('stores every input on every scan, whatever the program or a write left there', () => {
    const link = new LocalPlcLink(LINE)
    const inputs = { Go: true, Speed: 1.5, Count: 7 }
    // the program clears Go and Count at the end of each scan: the next scan reads them as given all the same
    for (let k = 0; k < 4; k++) expect(link.step(inputs, 0.01, 1)).toEqual({ Run: true, Out: 1.5, Seen: 7 })
    link.write({ Count: 99, Speed: 4 })
    expect(link.step(inputs, 0.01, 1)).toEqual({ Run: true, Out: 1.5, Seen: 7 })
  })

  it('looks the inputs up again when told they changed, and on every call when told nothing', () => {
    const link = new LocalPlcLink(LINE)
    const inputs: Record<string, TagValue> = { Go: true, Speed: 1.5, Count: 7 }
    expect(link.step(inputs, 0.01, 1)).toMatchObject({ Seen: 7 })
    // the same table written in place, as the controller's own worker hands its inputs on
    inputs.Count = 8
    inputs.Go = false
    expect(link.step(inputs, 0.01, 2)).toEqual({ Run: false, Out: 1.5, Seen: 8 })
    inputs.Count = 9
    expect(link.step(inputs, 0.01)).toMatchObject({ Seen: 9 })
    inputs.Count = 10
    expect(link.step(inputs, 0.01)).toMatchObject({ Seen: 10 })
    // an input no longer given keeps what the program left: here the zero it stores
    delete inputs.Count
    expect(link.step(inputs, 0.01, 3)).toMatchObject({ Seen: 0 })
  })

  it('hands back the same table until an output changes, a signed zero and a NaN told as before', () => {
    const link = new LocalPlcLink(LINE)
    const a = link.step({ Go: true, Speed: 0, Count: 1 }, 0.01, 1)
    expect(Object.isFrozen(a)).toBe(true)
    expect(link.step({ Go: true, Speed: 0, Count: 1 }, 0.01, 2)).toBe(a)
    const b = link.step({ Go: true, Speed: -0, Count: 1 }, 0.01, 3)
    expect(b).not.toBe(a)
    expect(Object.is(b.Out, -0)).toBe(true)
    const c = link.step({ Go: true, Speed: NaN, Count: 1 }, 0.01, 4)
    expect(c).not.toBe(b)
    expect(link.step({ Go: true, Speed: NaN, Count: 1 }, 0.01, 5)).toBe(c)
    expect(link.step({ Go: true, Speed: NaN, Count: 2 }, 0.01, 6)).not.toBe(c)
  })

  it('a rebind starts the copy over on the new lists', () => {
    const src = `VAR
  A : INT;
  B : INT;
END_VAR
B := A + 1;
`
    const link = new LocalPlcLink(src, { inputs: ['A'], outputs: ['B'] })
    expect(link.step({ A: 4 }, 0.01, 1)).toEqual({ B: 5 })
    link.write({ A: 9 })
    link.bind({ inputs: [], outputs: ['A', 'B'] })
    // the number is the one the last call had: the lists changed, so nothing of that call is kept, and A is no
    // longer stored over what was written to it
    expect(link.step({ A: 4 }, 0.01, 1)).toEqual({ A: 9, B: 10 })
  })

  it('a rebind holds the new outputs against their own numbers', () => {
    const src = `VAR
  A : INT;
  B : INT;
  C : INT;
END_VAR
B := A + 1;
`
    const link = new LocalPlcLink(src, { inputs: [], outputs: ['B'] })
    link.step({}, 0.01, 1)
    link.step({}, 0.01, 2)
    link.bind({ inputs: [], outputs: ['C', 'B'] })
    const a = link.step({}, 0.01, 3)
    expect(a).toEqual({ C: 0, B: 1 })
    expect(link.step({}, 0.01, 4)).toBe(a)
    // C is first in the new list, where B was in the old one
    link.write({ C: 5 })
    expect(link.step({}, 0.01, 5)).toEqual({ C: 5, B: 1 })
  })

  it('two names of one variable are stored in the order of the list, so the later one is read', () => {
    // one instance: its input is an input under its own name and under the bare one
    const src = `PROGRAM Lane
VAR_INPUT Go : BOOL; N : INT; END_VAR
VAR_OUTPUT Run : BOOL; Seen : INT; END_VAR
Run := Go;
Seen := N;
END_PROGRAM
CONFIGURATION C
  TASK T(INTERVAL := T#10ms, PRIORITY := 0);
  PROGRAM L WITH T : Lane;
END_CONFIGURATION
`
    const link = new LocalPlcLink(src)
    expect(link.inputs).toEqual(expect.arrayContaining(['L.Go', 'Go', 'L.N', 'N']))
    const later = (a: string, b: string): string => (link.inputs.indexOf(a) > link.inputs.indexOf(b) ? a : b)
    const inputs: Record<string, TagValue> = { 'L.Go': true, Go: false, 'L.N': 3, N: 8 }
    for (let k = 0; k < 3; k++) {
      const out = link.stepTask(0, inputs, 0.01, 1)
      expect(out['L.Run']).toBe(inputs[later('L.Go', 'Go')])
      expect(out['L.Seen']).toBe(inputs[later('L.N', 'N')])
    }
    // and the other way round
    const turned: Record<string, TagValue> = { 'L.Go': false, Go: true, 'L.N': 8, N: 3 }
    const out = link.stepTask(0, turned, 0.01, 2)
    expect(out['L.Run']).toBe(turned[later('L.Go', 'Go')])
    expect(out['L.Seen']).toBe(turned[later('L.N', 'N')])
  })
})

describe('online change force transfers and checkpoints', () => {
  const source = `VAR_OUTPUT Count, Other : DINT; LabelText : STRING; END_VAR
  Count := Count + 1;
  Other := Other + 1;
  LabelText := 'running';`
  const edited = source.replace('Count + 1', 'Count + 2')

  it('applies feedback, fixed settings and held values on each release across a checkpoint', () => {
    const program = `VAR_INPUT feedback, increment : DINT; END_VAR
    VAR_OUTPUT total : DINT; statusText : STRING; END_VAR
    total := feedback + increment;
    statusText := 'running';`
    const fresh = () => new LocalPlcLink(program, {
      inputs: [], outputs: [], links: [{ from: 'total', to: 'feedback' }], parameters: { increment: 3 },
    })
    const link = fresh()
    const scan = (p: LocalPlcLink) => p.step({ feedback: 100, increment: 200 }, 0.01)
    expect(scan(link).total).toBe(3)
    link.setForces({ increment: 5, statusText: 'held' })
    expect(scan(link)).toMatchObject({ total: 8, statusText: 'held' })
    const restore = link.captureLocal()!
    const branch = fresh()
    restore(branch)
    for (const p of [link, branch]) {
      expect(scan(p)).toMatchObject({ total: 13, statusText: 'held' })
      p.setForces({})
      expect(scan(p)).toMatchObject({ total: 16, statusText: 'running' })
    }
  })

  describe.each([false, true])('force changes before transfer (warm %s)', warm => {
    it('does not reapply numeric or text forces released after staging', () => {
      const live = new LocalPlcLink(source)
      live.setForces({ Count: 10, LabelText: 'locked' })
      const commit = live.prepareChange(edited, warm)!
      live.setForces({})
      expect(live.step({}, 0.01)).toMatchObject({ Count: 11, LabelText: 'running' })
      const next = commit()!
      expect(next.step({}, 0.01)).toMatchObject({ Count: warm ? 2 : 13, LabelText: 'running' })
    })

    it('transfers the latest replacement without disturbing the live link', () => {
      const live = new LocalPlcLink(source)
      live.setForces({ Count: 10, LabelText: 'old' })
      const commit = live.prepareChange(edited, warm)!
      live.setForces({ Other: 77, LabelText: 'current' })
      expect(live.step({}, 0.01)).toMatchObject({ Count: 11, Other: 77, LabelText: 'current' })
      const next = commit()!
      expect(live.step({}, 0.01)).toMatchObject({ Count: 12, Other: 77, LabelText: 'current' })
      live.setForces({})
      expect(next.step({}, 0.01)).toMatchObject({ Count: warm ? 2 : 13, Other: 77, LabelText: 'current' })
    })

    it('binds a force added after staging', () => {
      const live = new LocalPlcLink(source)
      const commit = live.prepareChange(edited, warm)!
      live.setForces({ Count: 42 })
      const next = commit()!
      expect(next.step({}, 0.01).Count).toBe(42)
      next.setForces({})
      expect(next.step({}, 0.01).Count).toBe(44)
      expect(live.step({}, 0.01).Count).toBe(42)
    })
  })
})

describe('port bindings for feedback links, USTRING and 64-bit subrange guards', () => {
  it('binds feedback and fixed values once and keeps exact integers and text through scans', () => {
    const source = `VAR_INPUT previous:ULINT; label:STRING[4]; gain:REAL; feedback:DINT; END_VAR
    VAR_OUTPUT n:ULINT:=ULINT#18446744073709551610; shown:STRING[4]; scaled:REAL; count:DINT; END_VAR
    count:=feedback+1; shown:=label; scaled:=gain;`
    const p = compile(source)
    const copy = bindPorts([{ source: p.port('n'), target: p.port('previous') }])
    expect(copy).toBeTypeOf('function')
    copy!()
    expect(p.get('previous')).toBe('18446744073709551610')
    const link = new LocalPlcLink(p, {
      inputs: [], outputs: [], links: [{ from: 'count', to: 'feedback' }],
      parameters: { label: 'ABCDE', gain: 1.5 },
    })
    expect(link.step({ gain: 0, label: '' }, .01)).toMatchObject({ count: 1, shown: 'ABCD', scaled: 1.5 })
    expect(link.step({}, .01)).toMatchObject({ count: 2 })
    link.bind({ inputs: [], outputs: [], parameters: { label: 'xyz' } })
    expect(link.step({ feedback: 2 }, .01)).toMatchObject({ count: 3, shown: 'xyz' })
  })

  it('checks each link before copying and truncates USTRING by encoded bytes', () => {
    const source = `TYPE Percent:INT(0..100); END_TYPE
    VAR_INPUT fraction:Percent; short:STRING[2]; utf:USTRING[5]; END_VAR
    VAR_OUTPUT drive:INT; raw:STRING[8]; wide:USTRING[12]; END_VAR`
    const p = compile(source)
    p.setInput('raw', 'abcdef')
    p.setInput('wide', 'a📦b')
    p.setInput('drive', 101)
    const copy = bindPorts([['raw', 'short'], ['drive', 'fraction'], ['wide', 'utf']].map(([a, b]) => ({ source: p.port(a!), target: p.port(b!) })))!
    expect(() => copy()).toThrow(/101 is outside Percent/)
    expect(p.get('short')).toBe('ab')
    expect(p.get('fraction')).toBe(0)
    expect(p.get('utf')).toBe('')
    p.setInput('drive', 51)
    copy()
    expect(p.get('fraction')).toBe(51)
    expect(p.get('utf')).toBe('a📦')
    const invalid = bindPorts([], [{ target: p.port('fraction'), value: -2 }])!
    expect(() => invalid()).toThrow(/-2 is outside Percent/)
    expect(p.get('fraction')).toBe(51)
  })

  it('guards signed and unsigned 64-bit links before storing an out-of-range value', () => {
    const p = compile(`TYPE
    High : ULINT(2..18446744073709551614);
    Low : LINT(-9223372036854775807..2);
    END_TYPE
    VAR_INPUT accepted:High; limit:Low; END_VAR
    VAR_OUTPUT request:ULINT; delta:LINT; END_VAR`)
    const copy = bindPorts([
      { source: p.port('request'), target: p.port('accepted') },
      { source: p.port('delta'), target: p.port('limit') },
    ])
    expect(copy).toBeTypeOf('function')
    p.setInput('request', '18446744073709551614')
    p.setInput('delta', '-9223372036854775807')
    copy!()
    expect(p.get('accepted')).toBe('18446744073709551614')
    expect(p.get('limit')).toBe('-9223372036854775807')
    p.setInput('request', '18446744073709551615')
    expect(() => copy!()).toThrow(/18446744073709551615 is outside High/)
    expect(p.get('accepted')).toBe('18446744073709551614')
    p.setInput('request', 2)
    p.setInput('delta', '-9223372036854775808')
    expect(() => copy!()).toThrow(/-9223372036854775808 is outside Low/)
    expect(p.get('accepted')).toBe(2)
    expect(p.get('limit')).toBe('-9223372036854775807')
  })
})
