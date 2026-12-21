import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { compile } from './compile'
import { installCompiler } from './rustCompiler'
import { specializeFunctions, wasmCompiler } from './rustCompilerWasm'
import { SCALAR_TYPES } from './types'

const library = readFileSync(new URL('../../examples/plc/in-band.st', import.meta.url), 'utf8')

it('specializes the example once per requested type and runs its concrete functions', () => {
  const st = specializeFunctions(library, ['INT', 'dint', 'ANY_REAL', 'REAL'])
  expect(st.match(/InBand_\w+ : BOOL/g)).toEqual([
    'InBand_INT : BOOL', 'InBand_DINT : BOOL', 'InBand_REAL : BOOL', 'InBand_LREAL : BOOL',
  ])
  expect(st).not.toContain('Reading')
  const restore = installCompiler(wasmCompiler())
  try {
    const program = compile(st + `
VAR valid, near : BOOL; END_VAR
valid := InBand_INT(25, 20, 30);
near := InBand_REAL(1.25, 1.3, 1.5);`)
    program.scan(0.01)
    expect(program.memory.valid).toBe(true)
    expect(program.memory.near).toBe(false)
  } finally {
    restore()
  }
})

it('compiles all elementary types, including calendar and string families, in one library', () => {
  const st = specializeFunctions(`TYPE Reading : INT; END_TYPE
FUNCTION Echo : Reading
VAR_INPUT sample : Reading; END_VAR
Echo := sample;
END_FUNCTION`, ['ANY', 'ANY_DATE', 'ANY_CHARS'])
  expect(st.match(/FUNCTION Echo_\w+/g)).toEqual(SCALAR_TYPES.map(type => `FUNCTION Echo_${type}`))
})

it('keeps UTF-16 offsets through comments and leaves quoted identifiers unchanged', () => {
  const text = specializeFunctions(`TYPE Reading : INT; END_TYPE
(* 📏 Reading, Measure *)
FUNCTION Measure : Reading
VAR_INPUT sample : Reading; END_VAR
VAR label : STRING; END_VAR
label := 'Reading, Measure';
Measure := sample;
END_FUNCTION
FUNCTION Twice : Reading
VAR_INPUT sample : Reading; END_VAR
Twice := Measure(sample) + Measure(sample);
END_FUNCTION`, ['DINT'])
  expect(text).toContain('(* 📏 Reading, Measure *)')
  expect(text).toContain("label := 'Reading, Measure';")
  expect(text).toContain('Twice_DINT := Measure_DINT(sample) + Measure_DINT(sample);')
})

it('reports compiler diagnostics instead of returning partial output', () => {
  expect(() => specializeFunctions(library, ['INT', 'ANY_DERIVED'])).toThrow(/ANY_DERIVED/)
  expect(() => specializeFunctions(library.replace('INT;', 'INT := 1;'), ['DINT'])).toThrow(/alias/i)
  expect(() => specializeFunctions(library + '\nPROGRAM P END_PROGRAM', ['INT'])).toThrow(/function/i)
  const arithmetic = `TYPE Reading : INT; END_TYPE
FUNCTION Twice : Reading
VAR_INPUT x : Reading; END_VAR
Twice := x + x;
END_FUNCTION`
  expect(() => specializeFunctions(arithmetic, ['INT', 'BOOL'])).toThrow(/Generated library does not compile/)
})
