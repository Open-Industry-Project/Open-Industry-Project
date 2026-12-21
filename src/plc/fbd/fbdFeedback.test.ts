import { describe, expect, it } from 'vitest'
import { compile } from '../compile'
import { exportProgram, toPlcopenXml } from '../exchange/export'
import { importIecText } from '../exchange/importText'
import { importPlcopenXml } from '../exchange/importXml'

const project = (body: string, declarations: string) => `<project><types><pous>
  <pou name="Loop" pouType="program">
    <interface><localVars>${declarations}</localVars></interface>
    <body><FBD>${body}</FBD></body>
  </pou>
</pous></types></project>`

const variable = (name: string, type: string) => `<variable name="${name}"><type>${type}</type></variable>`
const from = (id: number, name = 'OUT') => `<connection refLocalId="${id}" formalParameter="${name}"/>`
const target = (id: number, order: number, wire: string, name: string) => `
  <outVariable localId="${id}" executionOrderId="${order}">
    <connectionPointIn>${wire}</connectionPointIn><expression>${name}</expression>
  </outVariable>`

function block(id: number, order: number, type: string, inputs: Record<string, string>, instance = '', output = 'OUT'): string {
  const pins = Object.entries(inputs).map(([name, value]) =>
    `<variable formalParameter="${name}"><connectionPointIn>${value}</connectionPointIn></variable>`).join('')
  return `<block localId="${id}" executionOrderId="${order}" typeName="${type}" instanceName="${instance}">
    <inputVariables>${pins}</inputVariables>
    <outputVariables><variable formalParameter="${output}"/></outputVariables>
  </block>`
}

function versions(xml: string, proposal?: RegExp): string[] {
  const { source, notes, feedbackOrders } = importPlcopenXml(xml)
  if (proposal) {
    expect(feedbackOrders).toEqual([expect.stringMatching(proposal)])
    expect(notes).toEqual(feedbackOrders)
  } else {
    expect(notes).toEqual([])
    expect(feedbackOrders).toBeUndefined()
  }
  const back = importPlcopenXml(toPlcopenXml(source))
  expect(back.notes).toEqual([])
  expect(back.feedbackOrders).toBeUndefined()
  const st = importIecText(exportProgram(source, 'iec-text').content)
  expect(st.notes).toEqual([])
  return [source, back.source, st.source]
}

describe('PLCopen feedback', () => {
  it('uses the last output of the later instance on the next scan, even if it appears first in the file', () => {
    const xml = project([
      block(2, 2, 'R_TRIG', { CLK: from(1, 'Q1') }, 'Second', 'Q'),
      block(1, 1, 'RS', { S: '<expression>TRUE</expression>', R1: from(2, 'Q') }, 'First', 'Q1'),
      target(3, 3, from(2, 'Q'), 'Out'),
    ].join(''), variable('First', '<derived name="RS"/>') + variable('Second', '<derived name="R_TRIG"/>') + variable('Out', '<BOOL/>'))
    for (const source of versions(xml)) {
      expect(source).not.toContain('FbdWire')
      expect(source.indexOf('First(S')).toBeLessThan(source.indexOf('Second(CLK'))
      const p = compile(source)
      const trace = () => Array.from({ length: 6 }, () => { p.scan(0.1); return p.get('Out') })
      const first = trace()
      expect(first).toEqual([true, false, true, false, true, false])
      p.restart!()
      expect(trace()).toEqual(first)
    }
  })

  it('uses a typed local for a self-loop, separate from its output and other variables', () => {
    const xml = project(
      block(2, 1, 'ADD', { IN1: from(2), IN2: '<expression>1</expression>' }) + target(1, 2, from(2), 'Count'),
      variable('Count', '<DINT/>') + variable('FBDWIRE1', '<BOOL/>'),
    )
    for (const source of versions(xml)) {
      expect(source).toContain('FbdWire2 : DINT')
      const p = compile(source)
      for (let i = 1; i <= 6; i++) {
        p.scan(0.1)
        expect(p.get('Count')).toBe(i)
        expect(p.get('FBDWIRE1')).toBe(false)
      }
      p.restart!()
      p.scan(0.1)
      expect(p.get('Count')).toBe(1)
    }
  })

  it('preserves the scan boundary and direct fan-out through a pair of functions', () => {
    const xml = project(
      block(10, 2, 'NOT', { IN: from(20) }) +
      block(20, 1, 'MOVE', { IN: from(10) }) +
      target(30, 3, from(20), 'Early') + target(40, 4, from(10), 'Late'),
      variable('Early', '<BOOL/>') + variable('Late', '<BOOL/>'),
    )
    for (const source of versions(xml)) {
      const p = compile(source)
      for (const late of [true, false, true, false]) {
        p.scan(0.1)
        expect([p.get('Early'), p.get('Late')]).toEqual([!late, late])
      }
    }
  })

  it('uses the standard block pin type when no output variable names the function result', () => {
    const xml = project(
      block(1, 1, 'R_TRIG', { CLK: from(2) }, 'Pulse', 'Q') +
      block(2, 2, 'NOT', { IN: from(1, 'Q') }) + target(3, 3, from(1, 'Q'), 'Level'),
      variable('Pulse', '<derived name="R_TRIG"/>') + variable('Level', '<BOOL/>'),
    )
    for (const source of versions(xml)) {
      const p = compile(source)
      const trace = Array.from({ length: 6 }, () => { p.scan(0.1); return p.get('Level') })
      expect(trace).toEqual([false, true, false, true, false, true])
    }
  })

  it('does not create persistent wire storage inside a stateless function', () => {
    const xml = project(
      block(1, 1, 'NOT', { IN: from(1) }) + target(2, 2, from(1), 'Level'),
      variable('Level', '<BOOL/>'),
    ).replace('pouType="program"', 'pouType="function"')
    const result = importPlcopenXml(xml)
    expect(result.notes.join(' ')).toContain('stateless FUNCTION')
    expect(result.source).not.toContain('FbdWire')
  })

  it('imports an isolated self-loop with no order ID without asking for a review', () => {
    const xml = project(
      block(1, 0, 'ADD', { IN1: from(1), IN2: '<expression>1</expression>' }) + target(2, 1, from(1), 'N'),
      variable('N', '<DINT/>'),
    ).replace(' executionOrderId="0"', '')
    for (const source of versions(xml)) {
      const p = compile(source)
      for (let i = 1; i <= 4; i++) {
        p.scan(0.1)
        expect(p.get('N')).toBe(i)
      }
    }
  })

  it('breaks a tie by XML order and then follows wires, independently of local IDs', () => {
    const xml = project(
      block(40, 0, 'NOT', { IN: from(10) }) +
      block(10, 0, 'MOVE', { IN: from(20) }) +
      block(20, 0, 'MOVE', { IN: from(40) }) +
      target(30, 0, from(10), 'Q'),
      variable('Q', '<BOOL/>'),
    ).replaceAll(' executionOrderId="0"', '')
    const proposal = /POU 'Loop' has incomplete feedback order.*#40 NOT → #20 MOVE → #10 MOVE.*#10\.OUT → #40\.IN/
    for (const source of versions(xml, proposal)) {
      const p = compile(source)
      const scan = () => { p.scan(0.1); return p.get('Q') }
      expect([scan(), scan(), scan()]).toEqual([true, false, true])
      p.restart!()
      expect(scan()).toBe(true)
    }
  })

  it('respects the relative order of sparse IDs before choosing an unnumbered box', () => {
    const xml = project(
      block(10, 90, 'NOT', { IN: from(20) }) +
      block(20, 7, 'MOVE', { IN: from(30) }) +
      block(30, 0, 'MOVE', { IN: from(10) }) +
      target(40, 91, from(20), 'Early') + target(50, 92, from(10), 'Late'),
      variable('Early', '<BOOL/>') + variable('Late', '<BOOL/>'),
    )
    for (const source of versions(xml, /#20 MOVE → #10 NOT → #30 MOVE.*#30\.OUT → #20\.IN/)) {
      const p = compile(source)
      for (const value of [true, false, true, false]) {
        p.scan(0.1)
        expect([p.get('Early'), p.get('Late')]).toEqual([!value, value])
      }
    }
  })

  it('keeps dependencies between two cycles and names both feedback edges', () => {
    const xml = project(
      block(1, 0, 'OR', { IN1: from(1), IN2: from(2) }) +
      block(2, 0, 'NOT', { IN: from(2) }) + target(3, 0, from(1), 'Q'),
      variable('Q', '<BOOL/>'),
    )
    for (const source of versions(xml, /#2 NOT → #1 OR.*#1\.OUT → #1\.IN1.*#2\.OUT → #2\.IN/)) {
      const p = compile(source)
      for (let i = 0; i < 4; i++) {
        p.scan(0.1)
        expect(p.get('Q')).toBe(true)
      }
    }
  })

  it('reports an instance pin in the review and stores one result per call', () => {
    const xml = project(
      block(9, 0, 'R_TRIG', { CLK: from(8) }, 'Edge', 'Q') +
      block(8, 0, 'NOT', { IN: from(9, 'Q') }) + target(7, 0, from(9, 'Q'), 'Q'),
      variable('Edge', '<derived name="R_TRIG"/>') + variable('Q', '<BOOL/>'),
    )
    for (const source of versions(xml, /#9 Edge → #8 NOT.*#8\.OUT → #9\.CLK/)) {
      const p = compile(source)
      const trace = Array.from({ length: 4 }, () => { p.scan(0.1); return p.get('Q') })
      expect(trace).toEqual([false, true, false, true])
    }
  })

  it.each([
    ['executionOrderId', block(1, 1, 'NOT', { IN: from(2) }) + block(2, 1, 'NOT', { IN: from(1) })],
    ['executionOrderId', block(1, -1, 'NOT', { IN: from(2) }) + block(2, 2, 'NOT', { IN: from(1) })],
    ['invalid executionOrderId', block(1, 1.5, 'NOT', { IN: from(1) })],
    ['contradict a dependency', block(1, 3, 'NOT', { IN: from(1) }) +
      block(2, 1, 'OR', { IN1: from(1), IN2: from(3) }) + block(3, 0, 'NOT', { IN: from(2) })],
    ['contradict a dependency', block(1, 3, 'NOT', { IN: from(1) }) +
      block(2, 0, 'MOVE', { IN: from(1) }) + target(3, 1, from(2), 'Q')],
    ['unambiguous scalar type', block(1, 0, 'NOT', { IN: from(2) }) + block(2, 0, 'NOT', { IN: from(1) })],
    ['invalid connection', block(1, 0, 'OR', { IN1: from(2), IN2: from(99) }) +
      block(2, 0, 'NOT', { IN: from(1) }) + target(3, 0, from(1), 'Q')],
    ['unambiguous scalar type', block(1, 1, 'ADD', { IN1: from(1), IN2: '<expression>1</expression>' })],
    ['conflicting types', block(1, 1, 'NOT', { IN: from(1) }) + target(2, 2, from(1), 'Q') + target(3, 3, from(1), 'N')],
    ['more than once', block(1, 1, 'R_TRIG', { CLK: from(1, 'Q') }, 'P', 'Q') + block(2, 2, 'R_TRIG', { CLK: '<expression>FALSE</expression>' }, 'P', 'Q')],
  ])('refuses an ambiguous feedback path and explains the problem with %s', (reason, body) => {
    const result = importPlcopenXml(project(body, variable('Q', '<BOOL/>') + variable('N', '<INT/>')))
    expect(result.notes.join(' ')).toContain(reason)
    expect(result.feedbackOrders).toBeUndefined()
    expect(result.source).not.toContain('FBD')
  })
})
