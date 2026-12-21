import { describe, expect, it } from 'vitest'
import { parseXml } from '../../core/xml'
import { compile } from '../compile'
import { exportProgram, toPlcopenXml } from '../exchange/export'
import { importIecText } from '../exchange/importText'
import { importPlcopenXml } from '../exchange/importXml'
import { readDiagrams } from '../diagrams'
import { readFbdBody } from './fbdXml'

const trace = (source: string): unknown[][] => {
  const p = compile(source)
  return [false, true, true, true, false].map((on) => {
    p.setInput('Eye', on)
    p.scan(0.1)
    return [p.get('Active'), p.get('Alarm'), p.get('Level'), p.get('Clear'), p.get('Age')]
  })
}

describe('PLCopen FBD', () => {
  it('preserves gaps in named inputs and rejects bad pin names', () => {
    const source = `VAR n, product, clamped : INT; END_VAR
      FBD n := ADD(IN3 := 2, IN1 := 5);
        product := MUL(IN1 := 4, IN3 := 2);
        clamped := LIMIT(IN := -2, MX := 5); END_FBD`
    const xml = toPlcopenXml(source)
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    for (const text of [back.source, importIecText(exportProgram(source, 'iec-text').content).source]) {
      const p = compile(text)
      p.scan(0.01)
      expect([p.get('n'), p.get('product'), p.get('clamped')]).toEqual([7, 0, 0])
    }
    const graph = xml.match(/<FBD>[\s\S]*?<\/FBD>/)![0]
    for (const [pin, error] of [['IN0', /has no input/], ['IN1', /given twice/]] as const) {
      const notes: string[] = []
      const broken = parseXml(graph.replace('formalParameter="IN3"', `formalParameter="${pin}"`))
      expect(readFbdBody(broken, 'Main', message => notes.push(message))).toBeNull()
      expect(notes.join(' ')).toMatch(error)
    }
  })

  it('preserves named wires, scan order, instances and comments in a PLCopen round trip', () => {
    const source = `VAR_INPUT Eye : BOOL; END_VAR
      VAR Level : INT; Alarm, Clear, Active : BOOL; WaitTime : TON; Age : TIME; END_VAR
      FBD
        (* A & B < C *)
        Active := Eye AND (Level < 8);
        Level := LIMIT(0, Level + 1, 10);
        WaitTime(IN := Active // a pause must reset the timer
          , PT := T#200ms, Q => Alarm, ET => Age);
        Clear := NOT WaitTime.Q;
      END_FBD`
    const xml = toPlcopenXml(source)
    expect(xml).toContain('<FBD>')
    expect(xml).toContain('typeName="TON" instanceName="WaitTime"')
    expect(xml).toContain('typeName="AND" executionOrderId="1"')
    expect(xml).toContain('<outVariable ')
    expect(xml).toContain('A &amp; B &lt; C')
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    expect(readDiagrams(back.source).fbd[0]!.blocks[0]!.comment).toBe('A & B < C')
    expect(trace(back.source)).toEqual(trace(source))
    const st = exportProgram(source, 'iec-text')
    expect(st.content).not.toContain('END_FBD')
    expect(st.content).toContain('PT := T#200ms')
    expect(st.warnings.join('\n')).toContain('FBD')
  })

  it('round trips a user function and a function block with FBD bodies', () => {
    const source = `FUNCTION Twice : INT
      VAR_INPUT N : INT; END_VAR
      FBD Twice := N + N; END_FBD
      END_FUNCTION
      FUNCTION_BLOCK Accumulate
      VAR_INPUT Amount : INT; END_VAR
      VAR_OUTPUT Total : INT; END_VAR
      VAR_IN_OUT Delta : INT; END_VAR
      FBD Delta := Twice(Amount); Total := Total + Delta; END_FBD
      END_FUNCTION_BLOCK
      VAR Stepper : Accumulate; Level, Increment : INT; END_VAR
      FBD Stepper(Amount := 7, Delta := Increment, Total => Level); END_FBD`
    const xml = toPlcopenXml(source)
    expect(xml.match(/<FBD>/g)).toHaveLength(3)
    expect(xml).toContain('formalParameter="N"')
    expect(xml).toMatch(/<inOutVariables>\s*<variable formalParameter="Delta"/)
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    const p = compile(back.source)
    p.scan(0.01)
    p.scan(0.01)
    expect(p.get('Level')).toBe(28)
    expect(p.get('Increment')).toBe(14)
  })

  it('follows connections to a producer written later and executes it once for two consumers', () => {
    const graph = parseXml(`<FBD>
      <outVariable localId="5"><connectionPointIn><connection refLocalId="3" formalParameter="Q"/></connectionPointIn><expression>First</expression></outVariable>
      <outVariable localId="4"><connectionPointIn><connection refLocalId="3" formalParameter="Q"/></connectionPointIn><expression>Second</expression></outVariable>
      <block localId="3" typeName="R_TRIG" instanceName="Pulse">
        <inputVariables><variable formalParameter="CLK"><connectionPointIn><connection refLocalId="2" formalParameter="OUT"/></connectionPointIn></variable></inputVariables>
        <outputVariables><variable formalParameter="Q"/></outputVariables>
      </block>
      <block localId="2" typeName="AND">
        <inputVariables>
          <variable formalParameter="IN2"><connectionPointIn><expression>TRUE</expression></connectionPointIn></variable>
          <variable formalParameter="IN1"><connectionPointIn><connection refLocalId="1"/></connectionPointIn></variable>
        </inputVariables>
        <outputVariables><variable formalParameter="OUT"/></outputVariables>
      </block>
      <inVariable localId="1"><expression>Enable</expression></inVariable>
    </FBD>`)
    const text = readFbdBody(graph, 'Counter', (s) => { throw new Error(s) })
    expect(text?.match(/Pulse\(/g)).toHaveLength(1)
    const p = compile(`VAR_INPUT Enable : BOOL; END_VAR VAR First, Second : BOOL; Pulse : R_TRIG; END_VAR ${text}`)
    p.setInput('Enable', true)
    p.scan(0.01)
    expect([p.get('First'), p.get('Second')]).toEqual([true, true])
    p.scan(0.01)
    expect([p.get('First'), p.get('Second')]).toEqual([false, false])
  })

  it('keeps a shared stateful source on a named wire and resolves a connector with an expression', () => {
    const graph = parseXml(`<FBD>
      <connector localId="1" name="Run"><position x="0" y="0"/><connectionPointIn><expression>TRUE</expression></connectionPointIn></connector>
      <continuation localId="2" name="Run"><position x="0" y="0"/><connectionPointOut/></continuation>
      <block localId="3" typeName="R_TRIG" instanceName="Pulse"><position x="0" y="0"/>
        <inputVariables><variable formalParameter="CLK"><connectionPointIn><connection refLocalId="2"/></connectionPointIn></variable></inputVariables>
        <inOutVariables/><outputVariables><variable formalParameter="Q"><connectionPointOut/></variable></outputVariables>
      </block>
      <connector localId="4" name="Edge"><position x="0" y="0"/><connectionPointIn><connection refLocalId="3" formalParameter="Q"/></connectionPointIn></connector>
      <continuation name="Edge" localId="5"><position x="0" y="0"/><connectionPointOut/></continuation>
      <continuation name="Edge" localId="6"><position x="0" y="0"/><connectionPointOut/></continuation>
      <outVariable localId="7"><position x="0" y="0"/><connectionPointIn><connection refLocalId="5"/></connectionPointIn><expression>A</expression></outVariable>
      <outVariable localId="8"><position x="0" y="0"/><connectionPointIn><connection refLocalId="6"/></connectionPointIn><expression>B</expression></outVariable>
    </FBD>`)
    const text = readFbdBody(graph, 'Counter', message => { throw new Error(message) })
    expect(text?.match(/Pulse\(/g)).toHaveLength(1)
    const src = `VAR A, B : BOOL; Pulse : R_TRIG; END_VAR\n${text}`
    const back = importPlcopenXml(toPlcopenXml(src))
    expect(back.notes).toEqual([])
    for (const source of [src, back.source]) {
      const p = compile(source)
      for (const value of [true, false]) {
        p.scan(0.01)
        expect([p.get('A'), p.get('B')]).toEqual([value, value])
      }
    }
  })

  it('orders writes by executionOrderId even if the file puts them in reverse order', () => {
    const graph = parseXml(`<FBD>
      <outVariable localId="1" executionOrderId="2"><connectionPointIn><expression>N + 1</expression></connectionPointIn><expression>N</expression></outVariable>
      <outVariable localId="2" executionOrderId="1"><connectionPointIn><expression>1</expression></connectionPointIn><expression>N</expression></outVariable>
    </FBD>`)
    const body = readFbdBody(graph, 'Order', (s) => { throw new Error(s) })
    const p = compile(`VAR N : INT; END_VAR ${body}`)
    p.scan(0.01)
    expect(p.get('N')).toBe(2)
  })

  it.each([
    ['connector', '<connector localId="2" />'],
    ['cycle', '<block localId="3" typeName="NOT"><inputVariables><variable formalParameter="IN"><connectionPointIn><connection refLocalId="3"/></connectionPointIn></variable></inputVariables></block>'],
    ['invalid connection', '<outVariable localId="2"><connectionPointIn><connection refLocalId="99"/></connectionPointIn><expression>Bad</expression></outVariable>'],
    ['negation', '<inVariable localId="3" negated="true"><expression>A</expression></inVariable>'],
    ['more than one expression', '<outVariable localId="3"><connectionPointIn><expression>1; X := 2</expression></connectionPointIn><expression>N</expression></outVariable>'],
    ['against execution order', `<inVariable localId="4" executionOrderId="2"><expression>X</expression></inVariable>
      <outVariable localId="3" executionOrderId="1"><connectionPointIn><connection refLocalId="4"/></connectionPointIn><expression>Y</expression></outVariable>`],
    ['held across a write', `<inVariable localId="4" executionOrderId="1"><expression>X</expression></inVariable>
      <outVariable localId="2" executionOrderId="2"><connectionPointIn><expression>FALSE</expression></connectionPointIn><expression>X</expression></outVariable>
      <outVariable localId="3" executionOrderId="3"><connectionPointIn><connection refLocalId="4"/></connectionPointIn><expression>Y</expression></outVariable>`],
  ])('refuses the entire POU on %s', (reason, element) => {
    const notes: string[] = []
    const graph = parseXml(`<FBD><outVariable localId="1"><connectionPointIn><expression>1</expression></connectionPointIn><expression>Good</expression></outVariable>${element}</FBD>`)
    expect(readFbdBody(graph, 'BadPOU', (m) => notes.push(m))).toBeNull()
    expect(notes[0]).toContain('BadPOU')
    expect(notes[0]).toContain(reason)
  })
})
