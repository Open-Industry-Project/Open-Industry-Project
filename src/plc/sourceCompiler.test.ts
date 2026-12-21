import { describe, expect, it, vi } from 'vitest'
import { compilerFrom } from './compilerHost'
import { wasmCompiler, wasmHost } from './rustCompilerWasm'
import { sourceEdit } from './sourceEdit'

const units = (s: string) => Uint16Array.from({ length: s.length }, (_, i) => s.charCodeAt(i))
const source = 'VAR x : DINT; END_VAR\r\n' + 'x := x + 1;\r\n'.repeat(512)

it('sends only changed UTF-16 units and retains the last good revision through lexical errors', () => {
  const raw = wasmHost()
  const writes: number[] = []
  const deltas: number[] = []
  const rust = compilerFrom({
    ...raw,
    read(text) {
      writes.push(text.length)
      return raw.read(text)
    },
    edit(base, from, to, insert) {
      deltas.push(insert.length)
      return raw.edit(base, from, to, insert)
    },
  })
  const changed = source.replace('+ 1', '+ 23')
  let previous = source
  for (const text of [source, changed, changed + '(*', changed + '(* 🏭 *)', source]) {
    const actual = rust.lex(text)
    const clean = wasmHost().read(units(text))
    expect(actual).toEqual(clean.subarray(4, 4 + clean[0]!))
    if (text !== source || previous !== source) expect(deltas.at(-1)).toBe(sourceEdit(previous, text).insert.length)
    if (!text.endsWith('(*')) previous = text
  }
  expect(writes).toEqual([source.length])
  expect(deltas).toEqual([2, 2, 8, expect.any(Number)])
})

it('rejects unknown bases and out-of-bounds edits without changing the previous document', () => {
  const host = wasmHost()
  const revision = host.read(units(source))[3]!
  expect(revision).toBeGreaterThan(0)
  const put = units('(* ok *)')
  expect(host.edit(revision + 1, 0, 0, put)).toHaveLength(0)
  expect(host.edit(revision, 2, 1, put)).toHaveLength(0)
  expect(host.edit(revision, 0, source.length + 1, put)).toHaveLength(0)
  const packet = host.edit(revision, 0, 0, put)
  expect(packet[3]).toBe(revision + 1)
  expect(packet.subarray(4)).toEqual(wasmHost().read(units('(* ok *)' + source)).subarray(4))
})

it('passes a validated range through, then recomputes it if a cached revision skipped lexing', () => {
  const raw = wasmHost()
  const edits: number[][] = []
  const rust = compilerFrom({
    ...raw,
    edit(base, from, to, insert) {
      edits.push([from, to, insert.length])
      return raw.edit(base, from, to, insert)
    },
  })
  rust.lex(source)
  const from = source.indexOf('x :=')
  const first = source.replace('x := x + 1;', 'x := x + 23;')
  const replace = { from, to: from + 11, insert: 'x := x + 23;' }
  rust.noteEdit(source, first, replace)
  rust.lex('1 + 1')
  rust.lex(first)
  expect(edits).toEqual([[from, replace.to, replace.insert.length]])
  const cached = first.replace('DINT', 'LINT')
  rust.noteEdit(first, cached, sourceEdit(first, cached))
  const next = cached + 'x := 42;'
  rust.noteEdit(cached, next, sourceEdit(cached, next))
  const packet = rust.lex(next)
  const clean = wasmHost().read(units(next))
  expect(packet).toEqual(clean.subarray(4, 4 + clean[0]!))
  expect(edits.at(-1)?.[0]).toBe(first.indexOf('DINT'))
})

it.each([
  ['', 'abc', 0, 0, 'abc'],
  ['abc', '', 0, 3, ''],
  ['abc', 'abc', 3, 3, ''],
  ['ab\r\nc', 'ab\nc', 2, 3, ''],
  ['dog', 'dogs', 3, 3, 's'],
  ['dogs', 'frogs', 0, 1, 'fr'],
  ['A😀B', 'A😃B', 1, 3, '😃'],
  ['A😀B', 'A🨀B', 1, 3, '🨀'],
  ['😀xz', '😀123z', 2, 3, '123'],
  ['AA1B2CC', 'AA2B1CC', 2, 5, '2B1'],
] as const)('describes %s → %s as one UTF-16 replacement', (before, after, from, to, insert) => {
  const change = sourceEdit(before, after)
  expect(change).toEqual({ from, to, insert })
  expect(before.slice(0, change.from) + change.insert + before.slice(change.to)).toBe(after)
})

describe('Rust compiler query endpoints', () => {
  const rust = wasmCompiler()

  it('outlines top-level POUs and type declarations in source order', () => {
    const src = `TYPE
  Mode : (Idle, Run);
  Recipe : STRUCT a : INT; b : REAL; END_STRUCT;
  Speed : INT(0..100);
END_TYPE

FUNCTION_BLOCK FINAL Truck
VAR_INPUT go : BOOL; END_VAR
END_FUNCTION_BLOCK

FUNCTION Twice : INT
VAR_INPUT x : INT; END_VAR
Twice := x * 2;
END_FUNCTION

PROGRAM Palletizer
VAR x : BOOL; END_VAR
END_PROGRAM

CONFIGURATION C
  RESOURCE R ON PLC
    TASK T(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM I WITH T : Palletizer;
  END_RESOURCE
END_CONFIGURATION
`
    expect(rust.build(src)).toBeDefined()
    const entries = rust.outline(src)
    expect(entries?.map((e) => [e.kind, e.name])).toEqual([
      ['type', 'Mode'],
      ['type', 'Recipe'],
      ['type', 'Speed'],
      ['functionBlock', 'Truck'],
      ['function', 'Twice'],
      ['program', 'Palletizer'],
      ['configuration', 'C'],
    ])
  })

  it('omits type entries from an unclosed STRUCT inside a TYPE block', () => {
    const src = `TYPE
  A : INT;
END_TYPE

TYPE
  B : STRUCT x : INT;
END_TYPE
`
    expect(rust.outline(src)?.map((e) => [e.kind, e.name])).toEqual([['type', 'A']])
  })

  it('finds case-insensitive identifier references outside comments and strings', () => {
    const src = `(* Motor *)
VAR motor : BOOL; s : STRING := 'Motor'; END_VAR
MOTOR := TRUE;
`
    const refs = rust.textRefs(src, 'Motor')
    expect(refs).toEqual([
      { offset: src.indexOf('motor'), line: 2 },
      { offset: src.indexOf('MOTOR'), line: 3 },
    ])
  })

  it('returns empty refs on a lexical error', () => {
    const src = `VAR x : BOOL; END_VAR\n(* unclosed`
    expect(rust.textRefs(src, 'x')).toEqual([])
  })

  it('extracts structure, located addresses, words, value refs and surface directly in Rust', () => {
    const src = `PROGRAM Line
VAR_INPUT
  Eye : BOOL;
  Big : LINT;
END_VAR
VAR_OUTPUT
  Run : BOOL;
END_VAR
VAR
  Lamp AT %QX0.0 : BOOL;
  T1 : TON;
END_VAR
Run := Eye AND T1.Q AND Mode#Idle;
Lamp := Run;
END_PROGRAM

CONFIGURATION Cell
  RESOURCE R ON PLC
    TASK Fast(INTERVAL := T#25ms, PRIORITY := 1);
    PROGRAM L1 WITH Fast : Line;
  END_RESOURCE
END_CONFIGURATION
`
    const sec = rust.sections(src)!
    expect(sec.hasError).toBe(false)
    expect(sec.hasConfiguration).toBe(true)
    expect(sec.configurationOffset).toBe(src.indexOf('CONFIGURATION'))
    expect(sec.programTypes).toEqual(['Line'])
    expect(sec.hasTopLevelStatements).toBe(false)
    expect(sec.intervals).toEqual({ Fast: src.indexOf('T#25ms') })

    expect(rust.located(src)).toEqual(new Map([['%QX0.0', 'Lamp']]))

    const words = rust.sourceWords(src)!
    expect(words.idents.has('EYE')).toBe(true)
    expect(words.idents.has('IDLE')).toBe(true)
    expect(words.words.has('END_VAR')).toBe(true)
    expect(words.idents.has('END_VAR')).toBe(false)

    const refs = rust.valueRefs(src)!
    expect(refs.some((r) => r.name === 'T1.Q')).toBe(true)
    expect(refs.some((r) => r.name === 'Idle')).toBe(false)

    const compiled = rust.surface(src.replace(' AND Mode#Idle', ''), ['Eye', '%QX0.0', 'L1.Big'])!
    expect(compiled.surface.inputs).toEqual(['L1.Eye'])
    expect(compiled.surface.outputs).toEqual(['L1.Run', '%QX0.0'])
    expect(compiled.surface.wide).toEqual({ 'L1.Big': 'LINT' })
    expect(compiled.surface.aliases).toContainEqual(['Eye', 'L1.Eye'])
    expect(compiled.kinds).toEqual({ Eye: 'boolean', '%QX0.0': 'boolean', 'L1.Big': 'number' })
    expect(compiled.tasks[0]?.name).toBe('Fast')
  })
})

it('loads a Rust controller for headless execution without a prior compiler install', async () => {
  // A CLI gets a fresh module graph before a worker installs its compiler.
  vi.resetModules()
  const { compile } = await import('./compile')
  const { compiler, canAutoInstallCompiler } = await import('./rustCompiler')
  const text = 'VAR_OUTPUT count : DINT; END_VAR count := count + 1;'
  expect(compiler()).toBeUndefined()
  expect(canAutoInstallCompiler()).toBe(true)
  const program = compile(text)
  program.scan(.01)
  expect(program.memory.count).toBe(1)
})
