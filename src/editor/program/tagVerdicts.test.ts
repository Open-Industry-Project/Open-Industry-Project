import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import type { PartInstance } from '../../core/types'
import { compile } from '../../plc/compile'
import { controllerFor } from '../../plc/controller'
import { LocalPlcLink } from '../../plc/link/plcLink'
import { lineFacts, programFactsOf } from './programFacts'
import { programTagNamesNow as programTagNames, programTagVerdictsNow as programTagVerdicts, type ProgramCheck } from './tagVerdicts'

const PROGRAM = `VAR
  Motor : BOOL;
  Infeed : INT;
END_VAR
Motor := TRUE;`

const check = (source: string, over: Partial<ProgramCheck> = {}): ProgramCheck => ({ source, dialect: undefined, controller: null, scanMs: 10, ...over })
const part = (id: string, params: Record<string, unknown>): PartInstance => ({ id, type: 'part', packageId: 'x', params }) as unknown as PartInstance

describe('programTagVerdicts', () => {
  beforeAll(() =>
    registerPackage({
      format: PACKAGE_FORMAT,
      id: 'x',
      name: 'X',
      commsParam: 'enableComms',
      params: {
        enableComms: { type: 'boolean', default: false },
        runTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
        speedTag: { type: 'tag', dir: 'in', stType: 'REAL', default: '' },
        doneTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
        lamps: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', length: 10000 },
      },
      behavior: 'definePart({ step(){} })',
      geometry: { kind: 'rig', links: [], joints: [], bounds: { length: 1, width: 1, top: 1 } },
    } as PartPackage),
  )
  afterAll(() => clearPackages())

  it('offers an array once and verifies every bound element at the Inspector field', () => {
    const parts = [part('p', { enableComms: true, lamps: 'Lamp' })]
    const source = 'VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR VAR ok : BOOL; END_VAR ok := Lamp[9999];'
    const tags = programTagNames(check(source))!
    expect(tags.filter(tag => tag.name.startsWith('Lamp'))).toEqual([{ name: 'Lamp', type: 'BOOL', length: 10000, dir: 'in' }])
    const verdict = programTagVerdicts(parts, check(source))
    expect(verdict.get('Lamp', 10000)).toEqual({ declared: true, type: 'BOOL', drives: false, reads: true })
    expect(verdict.get('Lamp[9999]')).toEqual(verdict.get('Lamp', 10000))
    const short = programTagVerdicts(parts, check(source.replaceAll('9999', '9998')))
    expect(short.get('Lamp', 10000)).toEqual({ declared: false })
    expect(short.get('Lamp', 9999)).toEqual(verdict.get('Lamp', 10000))
    expect(short.get('Lamp', 10000)).toEqual({ declared: false })
    expect(short.get('Lamp')).toBeUndefined()
  })

  it('carries compact array declarations through the line program worker', () => {
    const wrapped = 'PROGRAM Main VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR END_PROGRAM'
    const table = controllerFor(wrapped, null, 10)!
    const facts = lineFacts(wrapped, table, ['Lamp[9999]'])
    expect(facts.error).toBeNull()
    expect(facts.surface?.arrayPorts).toMatchObject([{ alias: 'Lamp', lo: 0, hi: 9999, type: 'BOOL', dir: 'in' }])
    expect(facts.kinds['Lamp[9999]']).toBe('boolean')
  })

  it('accepts scalar record fields without suggesting the whole record as a tag', () => {
    const source = 'TYPE Cell : STRUCT Ready : BOOL; Pressure : REAL; END_STRUCT; END_TYPE VAR Cells : ARRAY[0..9999] OF Cell; END_VAR'
    const parts = [part('c1', { enableComms: true, runTag: 'Cells[9999].Ready', speedTag: 'Cells[9999].Pressure' })]
    const verdict = programTagVerdicts(parts, check(source))
    expect(verdict.get('Cells[9999].Ready')).toEqual({ declared: true, type: 'BOOL', drives: true, reads: false })
    expect(verdict.get('Cells[9999].Pressure')).toEqual({ declared: true, type: 'REAL', drives: true, reads: false })
    expect(programTagNames(check(source))).toEqual([])
  })

  it('says which wired names the program declares, and as what', () => {
    const v = programTagVerdicts([part('c1', { enableComms: true, runTag: 'Motor', speedTag: 'Infeed' }), part('c2', { enableComms: true, runTag: 'Motr' })], check(PROGRAM))
    expect(v.get('Motor')).toEqual({ declared: true, type: 'BOOL', drives: true, reads: false })
    expect(v.get('Infeed')).toEqual({ declared: true, type: 'INT', drives: true, reads: false })
    expect(v.get('Motr')).toEqual({ declared: false })
  })

  it('says a tag names a 64-bit integer, which no part is wired to, and not that it is a typo', () => {
    const src = 'VAR\n  Motor : BOOL;\n  Total : LINT;\nEND_VAR\nTotal := Total + 1;'
    const v = programTagVerdicts([part('c1', { enableComms: true, runTag: 'Motor', speedTag: 'total' })], check(src))
    expect(v.get('total')).toEqual({ declared: false, wide: 'LINT' })
    expect(programTagNames(check(src))!.map((t) => t.name)).toEqual(['Motor'])
    // under a sole program instance, by its bare name
    const inst = 'PROGRAM Main\nVAR\n  Mask : LWORD;\nEND_VAR\nMask := NOT Mask;\nEND_PROGRAM'
    expect(programTagVerdicts([part('c1', { enableComms: true, speedTag: 'Mask' })], check(inst)).get('Mask')).toEqual({ declared: false, wide: 'LWORD' })
  })

  it('says which way a declared tag is bound', () => {
    const io = `PROGRAM Main
VAR_INPUT
  Eye : BOOL;
END_VAR
VAR_OUTPUT
  Run : BOOL;
END_VAR
Run := Eye;
END_PROGRAM
`
    // a part reading the program's input is driven by nothing; a part writing its output is read by nothing
    const v = programTagVerdicts([part('c1', { enableComms: true, runTag: 'Eye', doneTag: 'Run' }), part('c2', { enableComms: true, runTag: 'Run', doneTag: 'Eye' })], check(io))
    expect(v.get('Eye')).toEqual({ declared: true, type: 'BOOL', drives: false, reads: true })
    expect(v.get('Run')).toEqual({ declared: true, type: 'BOOL', drives: true, reads: false })
  })

  it('binds a sole instance’s plain VAR by its bare name, as Play does', () => {
    const wrapped = `PROGRAM Main
VAR
  Run : BOOL;
  Done : BOOL;
END_VAR
Run := NOT Done;
END_PROGRAM
`
    const v = programTagVerdicts([part('c1', { enableComms: true, runTag: 'Run', doneTag: 'Done' })], check(wrapped))
    expect(v.get('Run')).toEqual({ declared: true, type: 'BOOL', drives: true, reads: false })
    expect(v.get('Done')).toEqual({ declared: true, type: 'BOOL', drives: false, reads: true })
  })

  it('says nothing of a part with comms off', () => {
    expect(programTagVerdicts([part('c1', { enableComms: false, runTag: 'Motr' })], check(PROGRAM)).size).toBe(0)
  })

  it('says nothing without a program it can compile', () => {
    const parts = [part('c1', { enableComms: true, runTag: 'Motr' })]
    expect(programTagVerdicts(parts, check('')).size).toBe(0)
    expect(programTagVerdicts(parts, check('VAR Motor : BOOL END_VAR')).size).toBe(0)
    expect(programTagVerdicts(parts, check(PROGRAM, { dialect: 'other' })).size).toBe(0)
  })
})

describe('the kind of a wired tag', () => {
  const TYPES = ['BOOL', 'SINT', 'INT', 'DINT', 'USINT', 'UINT', 'UDINT', 'REAL', 'LREAL', 'BYTE', 'WORD', 'DWORD', 'TIME', 'DATE', 'DT', 'TOD', 'STRING', 'WSTRING', 'USTRING', 'CHAR', 'WCHAR', 'UCHAR']
  const SRC = `
TYPE Pair : STRUCT A : INT; B : BOOL; END_STRUCT; END_TYPE
PROGRAM Main
VAR
${TYPES.map((t) => `  v${t} : ${t};`).join('\n')}
  P : Pair;
  Arr : ARRAY[0..3] OF INT;
END_VAR
END_PROGRAM
`
  const asked = [...TYPES.map((t) => `v${t}`), ...TYPES.map((t) => `Main.v${t}`), 'P.A', 'P.B', 'Arr[2]', 'vbool', 'VINT', 'Nothing', 'P']

  it('reports large array text and bit strings beyond the watch listing', () => {
    const source = `PROGRAM Panel
      VAR_INPUT Labels : ARRAY[0..9999] OF STRING; END_VAR
      VAR_OUTPUT Mask : ARRAY[-1..9998] OF WORD; END_VAR
      END_PROGRAM`
    const tags = { '': ['Panel.Labels[9999]', 'Labels[9999]', 'Mask[9998]', 'Mask[-1]', 'Mask[9999]', 'Mask[00]'] }
    const main = programFactsOf({ source, controller: controllerFor(source, null, 10), simulated: [], tags }).main
    expect(main?.kinds).toEqual({ 'Panel.Labels[9999]': 'string', 'Labels[9999]': 'string', 'Mask[9998]': 'number', 'Mask[-1]': 'number' })
  })

  it('is what the value table shows, for every type and spelling', () => {
    const link = new LocalPlcLink(compile(SRC))
    const watch = link.watch
    const expected: Record<string, string> = {}
    for (const tag of asked) {
      const v = watch[link.aliases.get(tag) ?? tag]
      if (v !== undefined) expected[tag] = typeof v
    }
    const facts = programFactsOf({ source: SRC, controller: null, simulated: [], tags: { '': asked } })
    expect(facts.main?.kinds).toEqual(expected)
    expect(expected['vBOOL']).toBe('boolean')
    expect(expected['vREAL']).toBe('number')
    expect(expected['P.B']).toBe('boolean')
    expect('vbool' in expected).toBe(false)
  })
})
