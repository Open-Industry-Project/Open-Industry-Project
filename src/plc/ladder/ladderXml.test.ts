// Ladder Diagram through PLCopen TC6 (ladderXml.ts): the <LD> graph a ladder POU exports as, and the rungs read back
// out of one written by hand from TC6's schema alone, and what the reader refuses rather than guesses.

import { describe, expect, it } from 'vitest'
import { CONFORMANCE_CASES } from '../conformanceCases'
import { toPlcopenXml } from '../exchange/export'
import { importPlcopenXml, parseXml } from '../exchange/importXml'
import { compile } from '../compile'
import { readLdBody } from './ladderXml'
import type { TagValue } from '../types'

/** Run a program's case steps, returning every watched variable after each scan. */
function run(src: string, steps: { in?: Record<string, TagValue>; dt?: number }[], watch: string[]): Record<string, TagValue | undefined>[] {
  const p = compile(src)
  return steps.map((s) => {
    for (const [k, v] of Object.entries(s.in ?? {})) p.setInput(k, v)
    p.scan(s.dt ?? 0.1)
    return Object.fromEntries(watch.map((w) => [w, p.get(w)]))
  })
}

const ldCases = CONFORMANCE_CASES.filter((c) => /LADDER/.test(c.src) && !c.rejects)

describe('a ladder POU through PLCopen and back', () => {
  it('draws every corpus ladder as <LD> and reads back a program that runs the same, scan for scan', () => {
    expect(ldCases.length).toBeGreaterThan(8)
    for (const c of ldCases) {
      const xml = toPlcopenXml(c.src)
      expect(xml, c.name).toContain('<LD>')
      const back = importPlcopenXml(xml)
      expect(back.notes, c.name).toEqual([])
      expect(back.source, c.name).toMatch(/LADDER[\s\S]*END_LADDER/)
      const watch = [...new Set(c.steps.flatMap((s) => Object.keys(s.expect ?? {})))]
      expect(run(back.source, c.steps, watch), `${c.name}\n${back.source}`).toEqual(run(c.src, c.steps, watch))
    }
  })

  it('reads the rungs back as they were written, but for coils in series, which it draws in parallel', () => {
    const src = `VAR_INPUT A, B : BOOL; END_VAR VAR_OUTPUT X, Y, Z : BOOL; W : TIME; END_VAR VAR T1 : TON; END_VAR
LADDER
  [|A|, |X|] |/B| (X);
  |A| T1(IN, PT := T#2s, ET => W) (Y) (Z);
END_LADDER`
    const back = importPlcopenXml(toPlcopenXml(src)).source
    expect(back).toContain('[|A|, |X|] |/B| (X);')
    expect(back).toContain('|A| T1(IN, PT := T#2s, ET => W, Q) [(Y), (Z)];')
  })

  it('draws a comparison that starts a rung with nothing linked into it, and reads it back', () => {
    const src = `VAR_INPUT A, B : BOOL; N : INT; END_VAR VAR_OUTPUT X, Y : BOOL; END_VAR
LADDER
  EQ(IN1 := N, IN2 := 3, OUT) |A| (X);
  [GT(IN1 := N, IN2 := 5, OUT), |B|] (Y);
END_LADDER`
    const xml = toPlcopenXml(src)
    const eq = /<block localId="(\d+)"[^>]*typeName="EQ">[\s\S]*?<\/block>/.exec(xml)!
    // the rail feeds none of its pins: both come from inVariables
    const railId = /<leftPowerRail localId="(\d+)"/.exec(xml)![1]
    expect(eq[0]).not.toContain(`refLocalId="${railId}"`)
    expect(xml).toContain(`<connection refLocalId="${eq[1]}" formalParameter="OUT"/>`)
    const back = importPlcopenXml(xml).source
    expect(back).toContain('EQ(IN1 := N, IN2 := 3, OUT) |A| (X);')
    expect(back).toContain('[GT(IN1 := N, IN2 := 5, OUT), |B|] (Y);')
  })
})

// A ladder written from TC6's schema alone, in the plainest shape it allows: every position 0,0 (positions are
// required, their values are not, so order comes from the file), the rails shared by every network, and what TC6 lets
// a tool add for itself - a vendorElement, addData - under a namespace made up for this test, which nothing here knows.
const EXTENSION = 'http://example.org/made-up-tool/decoration'

/** A network's lead-in: a comment, then a vendorElement carrying addData under the made-up namespace. */
const network = (id: number, title: string): string => `
      <comment localId="${id}" height="0" width="0"><position x="0" y="0"/><content><xhtml xmlns="http://www.w3.org/1999/xhtml">${title}</xhtml></content></comment>
      <vendorElement localId="${id + 1}"><position x="0" y="0"/><alternativeText><xhtml xmlns="http://www.w3.org/1999/xhtml">banner</xhtml></alternativeText>
        <addData><data name="${EXTENSION}/banner" handleUnknown="discard"><Banner xmlns="" style="wide"/></data></addData></vendorElement>`

const pinIn = (name: string, from: number): string => `<variable formalParameter="${name}"><connectionPointIn><connection refLocalId="${from}"/></connectionPointIn></variable>`
const inVar = (id: number, expr: string): string => `<inVariable localId="${id}"><position x="0" y="0"/><connectionPointOut/><expression>${expr}</expression></inVariable>`

const SCHEMA_SHAPED = `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
  <pou name="Cell" pouType="program">
    <interface><localVars>
      <variable name="Start"><type><BOOL/></type></variable><variable name="Stop"><type><BOOL/></type></variable>
      <variable name="Motor"><type><BOOL/></type></variable><variable name="Eye"><type><BOOL/></type></variable>
      <variable name="Late"><type><BOOL/></type></variable><variable name="Waited"><type><TIME/></type></variable>
      <variable name="Count"><type><INT/></type></variable><variable name="Counted"><type><BOOL/></type></variable>
      <variable name="T1"><type><derived name="TON"/></type></variable>
    </localVars></interface>
    <body><LD>
      <leftPowerRail localId="0"><position x="0" y="0"/><connectionPointOut formalParameter=""/></leftPowerRail>
      ${network(1, 'seal-in')}
      <contact localId="3"><position x="0" y="0"/><connectionPointIn><connection refLocalId="0"/></connectionPointIn><connectionPointOut/><variable>Start</variable></contact>
      <contact localId="4"><position x="0" y="0"/><connectionPointIn><connection refLocalId="0"/></connectionPointIn><connectionPointOut/><variable>Motor</variable></contact>
      <contact localId="5" negated="true"><position x="0" y="0"/><connectionPointIn><connection refLocalId="3"/><connection refLocalId="4"/></connectionPointIn><connectionPointOut/><variable>Stop</variable></contact>
      <coil localId="6"><position x="0" y="0"/><connectionPointIn><connection refLocalId="5"/></connectionPointIn><connectionPointOut/><variable>Motor</variable></coil>
      <addData><data name="${EXTENSION}/layout" handleUnknown="discard"><Layout xmlns="" grid="8"/></data></addData>
      ${network(8, '')}
      <contact localId="10"><position x="0" y="0"/><connectionPointIn><connection refLocalId="0"/></connectionPointIn><connectionPointOut/><variable>Eye</variable></contact>
      ${inVar(11, 'T#50MS')}
      <block localId="12" typeName="TON" instanceName="T1"><position x="0" y="0"/>
        <inputVariables>${pinIn('IN', 10)}${pinIn('PT', 11)}</inputVariables><inOutVariables/>
        <outputVariables>
          <variable formalParameter="Q"><connectionPointOut/></variable>
          <variable formalParameter="ET"><connectionPointOut><expression>Waited</expression></connectionPointOut></variable>
        </outputVariables></block>
      <coil localId="13"><position x="0" y="0"/><connectionPointIn><connection refLocalId="12" formalParameter="Q"/></connectionPointIn><connectionPointOut/><variable>Late</variable></coil>
      ${network(14, '')}
      <contact localId="16" edge="rising"><position x="0" y="0"/><connectionPointIn><connection refLocalId="0"/></connectionPointIn><connectionPointOut/><variable>Eye</variable></contact>
      ${inVar(17, 'Count')}${inVar(18, '1')}
      <block localId="19" typeName="ADD"><position x="0" y="0"/>
        <inputVariables>${pinIn('EN', 16)}${pinIn('IN1', 17)}${pinIn('IN2', 18)}</inputVariables><inOutVariables/>
        <outputVariables>
          <variable formalParameter="ENO"><connectionPointOut/></variable>
          <variable formalParameter="OUT"><connectionPointOut><expression>Count</expression></connectionPointOut></variable>
        </outputVariables></block>
      <coil localId="20"><position x="0" y="0"/><connectionPointIn><connection refLocalId="19" formalParameter="ENO"/></connectionPointIn><connectionPointOut/><variable>Counted</variable></coil>
      <rightPowerRail localId="21"><position x="0" y="0"/><connectionPointIn/></rightPowerRail>
    </LD></body>
  </pou>
  </pous></types>
  <instances><configurations/></instances>
</project>`

/** SCHEMA_SHAPED with its <LD> body swapped for `body` (the rails added around it). */
const withBody = (body: string): string => SCHEMA_SHAPED.replace(/<body><LD>[\s\S]*<\/LD><\/body>/, `<body><LD>
      <leftPowerRail localId="0"><position x="0" y="0"/><connectionPointOut formalParameter=""/></leftPowerRail>
      ${body}
      <rightPowerRail localId="2147483647"><position x="0" y="0"/><connectionPointIn/></rightPowerRail>
    </LD></body>`)

describe('reading a ladder written from the schema alone', () => {
  it('takes its networks in file order, keeps their comments, skips addData it does not know, and reads its pins', () => {
    const { source, notes } = importPlcopenXml(SCHEMA_SHAPED)
    expect(notes).toEqual([])
    expect(source).toContain(`LADDER
  (* seal-in *)
  [|Start|, |Motor|] |/Stop| (Motor);
  |Eye| T1(IN, PT := T#50MS, ET => Waited, Q) (Late);
  |P Eye| ADD(IN1 := Count, IN2 := 1, OUT => Count) (Counted);
END_LADDER`)
    expect(source).not.toContain('example.org')
    // and it is a program: the seal-in holds, the counter counts each rise once
    const t = run(source, [{ in: { Start: true } }, { in: { Start: false, Eye: true } }, {}, { in: { Eye: false } }, { in: { Eye: true } }], ['Motor', 'Count', 'Counted'])
    expect(t.map((r) => r['Motor'])).toEqual([true, true, true, true, true])
    expect(t.map((r) => r['Count'])).toEqual([0, 1, 1, 1, 2])
  })

  it('reads a comparison that starts a rung, with no EN drawn, alone or on a branch', () => {
    const compare = (id: number, type: string, a: number, b: number): string =>
      `<block localId="${id}" typeName="${type}"><position x="0" y="0"/><inputVariables>${pinIn('IN1', a)}${pinIn('IN2', b)}</inputVariables><inOutVariables/><outputVariables><variable formalParameter="OUT"><connectionPointOut/></variable></outputVariables></block>`
    const xml = withBody(`
      ${network(1, '')}
      ${inVar(5, 'Count')}${inVar(7, '5')}${compare(6, 'GT', 5, 7)}
      <contact localId="8"><position x="0" y="0"/><connectionPointIn><connection refLocalId="0"/></connectionPointIn><connectionPointOut/><variable>Eye</variable></contact>
      <coil localId="9"><position x="0" y="0"/><connectionPointIn><connection refLocalId="6" formalParameter="OUT"/><connection refLocalId="8"/></connectionPointIn><connectionPointOut/><variable>Late</variable></coil>
      ${network(10, '')}
      ${inVar(12, 'Count')}${inVar(13, '3')}${compare(14, 'EQ', 12, 13)}
      <contact localId="15"><position x="0" y="0"/><connectionPointIn><connection refLocalId="14" formalParameter="OUT"/></connectionPointIn><connectionPointOut/><variable>Start</variable></contact>
      ${inVar(16, '7')}
      <block localId="17" typeName="MOVE"><position x="0" y="0"/><inputVariables>${pinIn('EN', 15)}${pinIn('IN', 16)}</inputVariables><inOutVariables/>
        <outputVariables><variable formalParameter="ENO"><connectionPointOut/></variable><variable formalParameter="OUT"><connectionPointOut><expression>Count</expression></connectionPointOut></variable></outputVariables></block>
      <coil localId="18"><position x="0" y="0"/><connectionPointIn><connection refLocalId="17" formalParameter="ENO"/></connectionPointIn><connectionPointOut/><variable>Counted</variable></coil>`)
    const { source, notes } = importPlcopenXml(xml)
    expect(notes).toEqual([])
    expect(source).toContain(`LADDER
  [GT(IN1 := Count, IN2 := 5, OUT), |Eye|] (Late);
  EQ(IN1 := Count, IN2 := 3, OUT) |Start| MOVE(IN := 7, OUT => Count) (Counted);
END_LADDER`)
  })
})

describe('a box pin the file does not name, or a box the rung reaches twice, is named and the POU left out', () => {
  const adder = (inputs: string, result: string): string => withBody(`
      <contact localId="1"><position x="0" y="0"/><connectionPointIn><connection refLocalId="0"/></connectionPointIn><connectionPointOut/><variable>Eye</variable></contact>
      ${inVar(2, 'Count')}${inVar(3, '1')}
      <block localId="4" typeName="ADD"><position x="0" y="0"/><inputVariables>${pinIn('EN', 1)}${inputs}</inputVariables><inOutVariables/>
        <outputVariables><variable formalParameter="ENO"><connectionPointOut/></variable><variable formalParameter="${result}"><connectionPointOut><expression>Count</expression></connectionPointOut></variable></outputVariables></block>
      <coil localId="5"><position x="0" y="0"/><connectionPointIn><connection refLocalId="4" formalParameter="ENO"/></connectionPointIn><connectionPointOut/><variable>Counted</variable></coil>`)

  it('reads the named shape (the control for the cases below)', () => {
    const r = importPlcopenXml(adder(`${pinIn('IN1', 2)}${pinIn('IN2', 3)}`, 'OUT'))
    expect(r.notes).toEqual([])
    expect(r.source).toContain('|Eye| ADD(IN1 := Count, IN2 := 1, OUT => Count) (Counted);')
  })

  it('an input pin with an empty formalParameter', () => {
    const r = importPlcopenXml(adder(`${pinIn('', 2)}${pinIn('', 3)}`, 'OUT'))
    expect(r.notes.join(' ')).toMatch(/input pin that has no name/)
    expect(r.source).not.toMatch(/LADDER/)
  })

  it('an output pin with an empty formalParameter', () => {
    const r = importPlcopenXml(adder(`${pinIn('IN1', 2)}${pinIn('IN2', 3)}`, ''))
    expect(r.notes.join(' ')).toMatch(/output pin that has no name/)
    expect(r.source).not.toMatch(/LADDER/)
  })

  it('a second input linked to the same place on the rung as the first', () => {
    const r = importPlcopenXml(adder(`${pinIn('IN1', 2)}${pinIn('IN2', 1)}`, 'OUT'))
    expect(r.notes.join(' ')).toMatch(/on the rung by two inputs, EN and IN2/)
    expect(r.source).not.toMatch(/LADDER/)
  })
})

describe('named connections and networks in a ladder', () => {
  const vars = ['a', 'b', 'c', 'd', 'e', 'q'].map(name => `<variable name="${name}"><type><BOOL/></type></variable>`).join('')
  const pou = (body: string): ReturnType<typeof importPlcopenXml> =>
    importPlcopenXml(
      `<project xmlns="http://www.plcopen.org/xml/tc6_0201"><types><pous><pou name="P" pouType="program"><interface><localVars>${vars}</localVars></interface><body><LD><leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut formalParameter=""/></leftPowerRail>${body}</LD></body></pou></pous></types></project>`,
    )
  const contact = (id: number, v: string, ...from: number[]): string =>
    `<contact localId="${id}"><position x="0" y="0"/><connectionPointIn>${from.map((f) => `<connection refLocalId="${f}"/>`).join('')}</connectionPointIn><connectionPointOut/><variable>${v}</variable></contact>`

  it('reads a jump, the label it lands on and a return, one network each, in file order', () => {
    const coil = (id: number, v: string, from: number): string =>
      `<coil localId="${id}"><position x="0" y="0"/><connectionPointIn><connection refLocalId="${from}"/></connectionPointIn><connectionPointOut/><variable>${v}</variable></coil>`
    const r = pou(
      [
        contact(2, 'a', 1),
        '<jump localId="3" label="Past"><position x="0" y="0"/><connectionPointIn><connection refLocalId="2"/></connectionPointIn></jump>',
        contact(4, 'b', 1),
        coil(5, 'c', 4),
        '<label localId="6" label="Past"><position x="0" y="0"/></label>',
        contact(7, 'd', 1),
        '<return localId="8"><position x="0" y="0"/><connectionPointIn><connection refLocalId="7"/></connectionPointIn></return>',
        contact(9, 'b', 1),
        coil(10, 'q', 9),
      ].join(''),
    )
    expect(r.notes).toEqual([])
    expect(r.source).toContain('LADDER\n  |a| >>Past;\n  |b| (c);\n  Past: |d| RETURN;\n  |b| (q);\nEND_LADDER')
  })

  const connector = (n: number, name: string, from: number) =>
    `<connector localId="${n}" name="${name}"><position x="0" y="0"/><connectionPointIn><connection refLocalId="${from}"/></connectionPointIn></connector>`
  const continuation = (n: number, name: string) =>
    `<continuation localId="${n}" name="${name}"><position x="0" y="0"/><connectionPointOut/></continuation>`
  const output = (n: number, variable: string, from: number) =>
    `<coil localId="${n}"><position x="0" y="0"/><connectionPointIn><connection refLocalId="${from}"/></connectionPointIn><connectionPointOut/><variable>${variable}</variable></coil>`

  it('connects branches by name across the page in either order, through another connector', () => {
    const r = pou([contact(2, 'a', 1), continuation(3, 'Cold'), connector(4, 'Ready', 3),
      continuation(5, 'READY'), output(6, 'b', 5), continuation(7, 'Ready'), output(8, 'q', 7),
      connector(9, 'cold', 2)].join(''))
    expect(r.notes).toEqual([])
    expect(r.source).toContain('|a| [(b), (q)];')
    const back = importPlcopenXml(toPlcopenXml(r.source))
    expect(back.notes).toEqual([])
    for (const source of [r.source, back.source]) {
      const p = compile(source)
      for (const value of [false, true, false]) {
        p.setInput('a', value)
        p.scan(0.01)
        expect([p.watch.b, p.watch.q]).toEqual([value, value])
      }
    }
  })

  it('resolves operands and the original timer pin before reading a block on a rung', () => {
    const delay = withBody([
      contact(1, 'Eye', 0), connector(2, 'EyeLink', 1), continuation(3, 'EyeLink'),
      inVar(4, 'T#50ms'), connector(5, 'Duration', 4), continuation(6, 'Duration'),
      `<block localId="7" typeName="TON" instanceName="T1"><position x="0" y="0"/>
        <inputVariables>${pinIn('IN', 3)}${pinIn('PT', 6)}</inputVariables><inOutVariables/>
        <outputVariables>
          <variable formalParameter="Q"><connectionPointOut/></variable>
          <variable formalParameter="ET"><connectionPointOut><expression>Waited</expression></connectionPointOut></variable>
        </outputVariables></block>`,
      connector(8, 'Done', 7), continuation(9, 'Done'), output(10, 'Late', 9),
    ].join(''))
    for (const pin of ['', ' formalParameter="q"']) {
      const r = importPlcopenXml(delay.replace('refLocalId="7"', `refLocalId="7"${pin}`))
      expect(r.notes).toEqual([])
      expect(r.source).toContain('|Eye| T1(IN, PT := T#50ms, ET => Waited, Q) (Late);')
      expect(run(r.source, [{ in: { Eye: true }, dt: 0.05 }, { dt: 0.05 }], ['Late', 'Waited']))
        .toEqual([{ Late: false, Waited: 0 }, { Late: true, Waited: 50 }])
    }
    const broken = importPlcopenXml(delay.replace('refLocalId="7"', 'refLocalId="7" formalParameter="Other"'))
    expect(broken.notes.join(' ')).toContain('no matching block output')
    expect(broken.source).not.toContain('LADDER')
  })

  it.each([
    ['no driver', '<connector localId="2" name="Test"><position x="0" y="0"/></connector>'],
    ['no matching connector', continuation(2, 'Missing') + output(3, 'q', 2)],
    ['no source', connector(2, 'Broken', 99) + continuation(3, 'Broken')],
    ['ambiguous drivers', connector(2, 'A', 1) + connector(3, 'a', 1) + continuation(4, 'a')],
    ['ambiguous drivers', connector(2, 'A', 1).replace('</connectionPointIn>', '<connection refLocalId="1"/></connectionPointIn>')],
    ['duplicate localId', contact(2, 'a', 1) + connector(2, 'A', 1)],
    ['cycle of connectors', connector(2, 'One', 5) + continuation(3, 'One') + connector(4, 'Two', 3) + continuation(5, 'Two')],
    ['cycle in its ladder wiring', contact(2, 'a', 4) + connector(3, 'Loop', 2) + continuation(4, 'Loop')],
  ])('leaves out the POU with %s', (reason, body) => {
    const r = pou(body + output(20, 'q', 1))
    expect(r.notes.join(' ')).toContain(reason)
    expect(r.notes.join(' ')).toContain("POU 'P'")
    expect(r.source).not.toMatch(/PROGRAM P|LADDER/)
  })

  it('expands a plain contact bridge and refuses one that would duplicate edge memory', () => {
    // the Wheatstone shape: a and b from the rail, c across from a's output to b's, d after a, then one more contact
    // after b's output (which c joins) and d and it into the coil
    const bridge = [contact(2, 'a', 1), contact(3, 'b', 1), contact(4, 'c', 2), contact(5, 'd', 2), contact(6, 'e', 3, 4), `<coil localId="7"><position x="0" y="0"/><connectionPointIn><connection refLocalId="5"/><connection refLocalId="6"/></connectionPointIn><connectionPointOut/><variable>q</variable></coil>`].join('')
    const plain = pou(bridge)
    expect(plain.notes).toEqual([])
    const back = importPlcopenXml(toPlcopenXml(plain.source))
    expect(back.notes).toEqual([])
    for (const source of [plain.source, back.source]) {
      const p = compile(source)
      for (let bits = 0; bits < 32; bits++) {
        const [a, b, c, d, e] = [1, 2, 4, 8, 16].map(bit => !!(bits & bit))
        for (const [key, value] of Object.entries({ a, b, c, d, e })) p.setInput(key, value!)
        p.scan(0.01)
        expect(p.watch.q, String(bits)).toBe((a && d) || ((b || (a && c)) && e))
      }
    }
    const r = pou(bridge.replace('contact localId="2"', 'contact localId="2" edge="rising"'))
    expect(r.notes.join(' ')).toMatch(/not series-parallel \(a bridge\)/)
    expect(r.source).not.toMatch(/PROGRAM P|LADDER/)
  })

  it('an element nothing on the left rail reaches', () => {
    expect(pou(`<coil localId="2"><position x="0" y="0"/><connectionPointIn><connection refLocalId="9"/></connectionPointIn><connectionPointOut/><variable>q</variable></coil>`).notes.join(' ')).toMatch(/not connected to the left rail/)
  })
})

describe('the reader, on its own', () => {
  it('takes a document with no rungs as an empty section', () => {
    expect(readLdBody(parseXml('<LD/>'), 'P', () => {})).toBe('LADDER\nEND_LADDER')
  })
})
