import { expect, it } from 'vitest'
import { builtinResultType, conversionNames } from './builtins'
import { compile } from './compile'
import { conversionCases } from './conversionCases'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'
import { aliasesOfProgram } from './link/plcLink'
import { SCALAR_TYPES } from './types'

const samples = conversionCases()

it('covers every advertised conversion and checks the scalar pairs left out of the catalog', () => {
  const listed = new Set(conversionNames())
  expect(samples.flatMap(s => s.checks.map(c => c.name)).sort()).toEqual([...listed].sort())
  for (const src of SCALAR_TYPES) for (const dst of SCALAR_TYPES) {
    if (src === dst) continue
    const name = `${src}_TO_${dst}`
    if (!listed.has(name)) expect(() => builtinResultType(name, [src], { line: 1, col: 1, offset: 0 }), name).toThrow()
  }
})

it.each(samples)('checks $source conversions before and after exchange', ({ st, checks }) => {
  const xml = exportProgram(st, 'plcopen-xml').content
  for (const src of [st, importPlcopenXml(xml).source, exportProgram(st, 'iec-text').content]) {
    const program = compile(src)
    const aliases = aliasesOfProgram(program)
    program.scan(0.01)
    for (const { name, key, expected } of checks) expect.soft(program.get(aliases.get(key) ?? key), name).toBe(expected)
  }
})
