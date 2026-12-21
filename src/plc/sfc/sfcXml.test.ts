import { describe, expect, it } from 'vitest'
import { compile } from '../compile'
import { readDiagrams } from '../diagrams'
import { expandDiagrams, exportProgram, toPlcopenXml } from '../exchange/export'
import { importPlcopenXml, parseXml } from '../exchange/importXml'
import { readSfcBody } from './sfcXml'

const readSfc = (src: string) => readDiagrams(src).sfc

const line = `VAR_INPUT Go, Hold : BOOL; END_VAR
VAR_OUTPUT Moving : BOOL; N : INT; END_VAR
INITIAL_STEP Ready : Rest(N); END_STEP
STEP Advance : Drive(N); END_STEP
STEP Paused : Rest(N); END_STEP
TRANSITION FROM Ready TO Advance := Go AND N < 5 // permit
; END_TRANSITION
TRANSITION FROM Advance TO Paused := Hold; END_TRANSITION
TRANSITION FROM Paused TO Advance := NOT Hold; END_TRANSITION
TRANSITION FROM Advance TO Ready := NOT Go; END_TRANSITION
ACTION Rest : Moving := FALSE; END_ACTION
ACTION Drive :
  Moving := TRUE;
  N := N + 1; // count
END_ACTION`

const parallel = `VAR_INPUT Start, Ready, Reset : BOOL; END_VAR
VAR_OUTPUT Both : BOOL; Count : INT; END_VAR
INITIAL_STEP Idle : Clear(N); END_STEP
STEP Pick : PickLoad(N); END_STEP
STEP Stage : END_STEP
STEP Place : PlaceLoad(N); END_STEP
STEP Pack : END_STEP
STEP Finished : Mark(N); END_STEP
TRANSITION FROM Idle TO (Stage, Pick) := Start; END_TRANSITION
TRANSITION FROM Idle TO Pick := NOT Start; END_TRANSITION
TRANSITION FROM (Stage, Pick) TO (Pack, Place) := Ready; END_TRANSITION
TRANSITION FROM Pick TO Idle := Reset; END_TRANSITION
TRANSITION FROM (Place, Pack) TO Finished := TRUE; END_TRANSITION
TRANSITION FROM Finished TO Idle := Reset; END_TRANSITION
ACTION Clear : Both := FALSE; END_ACTION
ACTION PickLoad : Count := Count + 1; END_ACTION
ACTION PlaceLoad : Count := Count + 10; END_ACTION
ACTION Mark : Both := TRUE; END_ACTION`

const multipleInitials = `VAR_INPUT DwellTime : TIME; END_VAR
VAR_OUTPUT Count : INT; END_VAR
INITIAL_STEP Loading : Early(L, DwellTime); END_STEP
INITIAL_STEP Staging : Late(D, DwellTime); END_STEP
STEP Done : END_STEP
TRANSITION FROM (Loading, Staging) TO Done := Loading.T >= T#50ms; END_TRANSITION
ACTION Early : Count := Count + 1; END_ACTION
ACTION Late : Count := Count + 10; END_ACTION`

const qualified = `VAR_OUTPUT Count : INT; END_VAR
INITIAL_STEP Boot :
  StartHold(S); Off(R); Limited(L, T#40ms); Delayed(D, T#20ms);
  Pulse(P); Leave(P0); Enter(P1); Wake(SD, T#20ms);
  WaitOn(DS, T#30ms); Brief(SL, T#50ms); Always(N);
END_STEP
STEP Done : StartHold(R); Off(S); END_STEP
TRANSITION FROM Boot TO Done := Boot.T >= T#60ms; END_TRANSITION
ACTION StartHold : Count := Count + 1; END_ACTION
ACTION Off : Count := Count + 2; END_ACTION
ACTION Limited : Count := Count + 4; END_ACTION
ACTION Delayed : Count := Count + 8; END_ACTION
ACTION Pulse : Count := Count + 16; END_ACTION
ACTION Leave : Count := Count + 32; END_ACTION
ACTION Enter : Count := Count + 64; END_ACTION
ACTION Wake : Count := Count + 128; END_ACTION
ACTION WaitOn : Count := Count + 256; END_ACTION
ACTION Brief : Count := Count + 512; END_ACTION
ACTION Always : Count := Count + 1024; END_ACTION`

function run(src: string) {
  const p = compile(src)
  return [[false, false], [true, false], [false, true], [false, true], [false, false], [false, false]].map(([go, hold]) => {
    p.setInput('Go', go!)
    p.setInput('Hold', hold!)
    p.scan(0.01)
    return [p.get('Moving'), p.get('N')]
  })
}

describe('PLCopen SFC', () => {
  it('exchanges named actions, selection priorities, jumps and ST guards with the same behaviour as expanded ST', () => {
    const xml = toPlcopenXml(line)
    expect(xml).toContain('<SFC>')
    expect(xml).toContain('<selectionDivergence ')
    expect(xml).toContain('<jumpStep ')
    expect(xml).toContain('<actions>')
    expect(xml).toContain('N &lt; 5')
    expect(xml).not.toContain('SFC_X')
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    expect(readSfc(back.source)[0]!.transitions.map(t => t.guard)).toEqual(readSfc(line)[0]!.transitions.map(t => t.guard))
    const expected = [[false, 0], [true, 1], [false, 1], [false, 1], [true, 2], [false, 2]]
    expect(run(line)).toEqual(expected)
    expect(run(back.source)).toEqual(expected)
    expect(run(expandDiagrams(line))).toEqual(expected)
    expect(exportProgram(line, 'iec-text').content).not.toMatch(/INITIAL_STEP|END_TRANSITION/)
  })

  it('keeps a chart in a function block while its caller remains in ST', () => {
    const src = `FUNCTION_BLOCK DriveCell\n${line}\nEND_FUNCTION_BLOCK
VAR_INPUT Go, Hold : BOOL; END_VAR
VAR_OUTPUT Moving : BOOL; N : INT; END_VAR
VAR Motor : DriveCell; END_VAR
Motor(Go := Go, Hold := Hold, Moving => Moving, N => N);`
    const imported = importPlcopenXml(toPlcopenXml(src))
    expect(imported.notes).toEqual([])
    expect(readSfc(imported.source)[0]!.pou).toBe('DriveCell')
    expect(run(imported.source)).toEqual(run(src))
  })

  it('follows named ST conditions and a convergence even when steps precede transitions in the file', () => {
    const pou = parseXml(`<pou name="Cycle">
      <transitions><transition name="Ready"><body><ST>Go</ST></body></transition></transitions>
    </pou>`)
    const graph = parseXml(`<SFC>
      <step localId="1" name="Idle" initialStep="1"/>
      <step localId="2" name="Run"><connectionPointIn><connection refLocalId="6"/></connectionPointIn></step>
      <selectionDivergence localId="3"><connectionPointIn><connection refLocalId="1"/></connectionPointIn></selectionDivergence>
      <transition localId="4" priority="2"><connectionPointIn><connection refLocalId="3"/></connectionPointIn><condition><inline><ST>FALSE</ST></inline></condition></transition>
      <transition localId="5" priority="1"><connectionPointIn><connection refLocalId="3"/></connectionPointIn><condition><reference name="Ready"/></condition></transition>
      <selectionConvergence localId="6">
        <connectionPointIn><connection refLocalId="4"/></connectionPointIn>
        <connectionPointIn><connection refLocalId="5"/></connectionPointIn>
      </selectionConvergence>
    </SFC>`)
    const src = readSfcBody(graph, pou, error => { throw new Error(error) })
    expect(readSfc(src!)[0]!.transitions.map(t => t.guard)).toEqual(['Go', 'FALSE'])
  })

  it('resolves connectors on step links without rejecting a chart loop', () => {
    const graph = parseXml(`<SFC>
      <step localId="1" name="Idle" initialStep="true"><position x="0" y="0"/><connectionPointIn><connection refLocalId="6"/></connectionPointIn><connectionPointOut/></step>
      <connector localId="2" name="StartLink"><position x="0" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn></connector>
      <continuation localId="3" name="StartLink"><position x="0" y="0"/><connectionPointOut/></continuation>
      <transition localId="4"><position x="0" y="0"/><connectionPointIn><connection refLocalId="3"/></connectionPointIn><connectionPointOut/><condition><inline><ST>Go</ST></inline></condition></transition>
      <step localId="5" name="Run"><position x="0" y="0"/><connectionPointIn><connection refLocalId="4"/></connectionPointIn><connectionPointOut/></step>
      <transition localId="6"><position x="0" y="0"/><connectionPointIn><connection refLocalId="5"/></connectionPointIn><connectionPointOut/><condition><inline><ST>NOT Go</ST></inline></condition></transition>
    </SFC>`)
    const text = readSfcBody(graph, parseXml('<pou name="Line" pouType="program"/>'), message => { throw new Error(message) })
    expect(text).toContain('TRANSITION FROM Idle TO Run := Go;')
    expect(text).toContain('TRANSITION FROM Run TO Idle := NOT Go;')
    const back = importPlcopenXml(toPlcopenXml(`VAR_INPUT Go : BOOL; END_VAR\n${text}`))
    expect(back.notes).toEqual([])
    expect(readSfc(back.source)[0]!.transitions.map(t => t.guard)).toEqual(['Go', 'NOT Go'])
  })

  it('reads a choice after a join and follows the declared fork pins rather than the order of the steps', () => {
    const graph = parseXml(`<SFC>
      <step localId="1" name="Idle" initialStep="true"/>
      <transition localId="2"><connectionPointIn><connection refLocalId="1"/></connectionPointIn><condition><inline><ST>TRUE</ST></inline></condition></transition>
      <simultaneousDivergence localId="3">
        <connectionPointIn><connection refLocalId="2"/></connectionPointIn>
        <connectionPointOut formalParameter="Upper"/><connectionPointOut formalParameter="Lower"/>
      </simultaneousDivergence>
      <step localId="4" name="A"><connectionPointIn><connection refLocalId="3" formalParameter="Lower"/></connectionPointIn></step>
      <step localId="5" name="B"><connectionPointIn><connection refLocalId="3" formalParameter="Upper"/></connectionPointIn></step>
      <simultaneousConvergence localId="6">
        <connectionPointIn><connection refLocalId="4"/></connectionPointIn>
        <connectionPointIn><connection refLocalId="5"/></connectionPointIn>
      </simultaneousConvergence>
      <selectionDivergence localId="7"><connectionPointIn><connection refLocalId="6"/></connectionPointIn></selectionDivergence>
      <transition localId="8" priority="3"><connectionPointIn><connection refLocalId="7"/></connectionPointIn><condition><inline><ST>TRUE</ST></inline></condition></transition>
      <transition localId="9" priority="2"><connectionPointIn><connection refLocalId="7"/></connectionPointIn><condition><inline><ST>FALSE</ST></inline></condition></transition>
      <jumpStep localId="10" targetName="Idle"><connectionPointIn><connection refLocalId="8"/></connectionPointIn></jumpStep>
      <step localId="11" name="Finished"><connectionPointIn><connection refLocalId="9"/></connectionPointIn></step>
    </SFC>`)
    const source = readSfcBody(graph, parseXml('<pou name="Test"/>'), error => { throw new Error(error) })
    expect(source).toContain('TRANSITION FROM Idle TO (B, A) := TRUE;')
    expect(source).toContain('TRANSITION FROM (A, B) TO Finished := FALSE;')
    expect(source).toContain('TRANSITION FROM (A, B) TO Idle := TRUE;')
    expect(compile(source!)).toBeDefined()
  })

  it('preserves fork and join endpoint order even with selection before the join and after the fork', () => {
    const xml = toPlcopenXml(parallel)
    for (const tag of ['simultaneousDivergence', 'simultaneousConvergence', 'selectionDivergence', 'selectionConvergence']) {
      expect(xml).toContain(`<${tag} `)
    }
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    const endpoints = (src: string) => readSfc(src)[0]!.transitions.map(t => [
      t.sources.map(s => s.name), t.destinations.map(s => s.name), t.guard,
    ])
    expect(endpoints(back.source)).toEqual(endpoints(parallel))
    const scan = (src: string) => {
      const p = compile(src)
      const s = readSfc(src)[0]!
      p.setInput('Start', true)
      return [false, false, false, true, false].map(ready => {
        p.setInput('Ready', ready)
        p.scan(0.01)
        const w = p.watch
        return s.steps.filter(step => w[step.active]).map(step => step.name)
      })
    }
    const steps = [['Idle'], ['Pick', 'Stage'], ['Pick', 'Stage'], ['Place', 'Pack'], ['Finished']]
    expect(scan(parallel)).toEqual(steps)
    expect(scan(back.source)).toEqual(steps)
  })

  it('preserves concurrent initial steps and the name of an adjustable TIME input', () => {
    const xml = toPlcopenXml(multipleInitials)
    expect(xml.match(/initialStep="true"/g)).toHaveLength(2)
    expect(xml.match(/duration="DwellTime"/g)).toHaveLength(2)
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    expect(back.source).toContain('Early(L, DwellTime);')
    expect(back.source).toContain('Late(D, DwellTime);')
    const scan = (src: string, duration: number) => {
      const p = compile(src)
      p.setInput('DwellTime', duration)
      return Array.from({ length: 6 }, () => {
        p.scan(0.01)
        return p.get('Count')
      })
    }
    for (const source of [multipleInitials, back.source]) {
      expect(scan(source, 20)).toEqual([1, 2, 12, 22, 32, 32])
      expect(scan(source, 40)).toEqual([1, 2, 3, 4, 14, 14])
    }
  })

  it('preserves each action qualifier, TIME duration and scan result across PLCopen', () => {
    const xml = toPlcopenXml(qualified)
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    const associations = (src: string) => readSfc(src)[0]!.steps.map(s =>
      s.associations.map(a => [a.name, a.qualifier, a.duration]))
    expect(associations(back.source)).toEqual(associations(qualified))
    expect(xml).toContain('qualifier="SD" duration="T#20ms"')
    expect(xml).toContain('qualifier="P0"')
    const counts = (src: string) => {
      const p = compile(src)
      return Array.from({ length: 10 }, () => {
        p.scan(0.01)
        return p.get('Count')
      })
    }
    expect(counts(back.source)).toEqual(counts(qualified))
  })

  it('keeps a duration selected from a table as a symbolic reference', () => {
    const source = `TYPE Recipe : STRUCT WaitTimes : ARRAY[1..2] OF TIME; END_STRUCT END_TYPE
VAR Config : Recipe; Row : INT := 1; Count : INT; END_VAR
INITIAL_STEP Start : Advance(D, Config.WaitTimes[Row]); END_STEP
ACTION Advance : Count := Count + 1; END_ACTION`
    const xml = toPlcopenXml(source)
    expect(xml).toContain('duration="Config.WaitTimes[Row]"')
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    expect(back.source).toContain('Advance(D, Config.WaitTimes[Row]);')
    expect(compile(back.source)).toBeDefined()
  })

  it('refuses a split with a missing output or a join with only one input', () => {
    const xml = toPlcopenXml(parallel)
    const brokenFork = xml.replace(/(<simultaneousDivergence [\s\S]*?)<connectionPointOut [^>]*>.*?<\/connectionPointOut>/, '$1')
    const brokenJoin = xml.replace(/(<simultaneousConvergence [\s\S]*?)<connectionPointIn>.*?<\/connectionPointIn>/, '$1')
    for (const damaged of [brokenFork, brokenJoin]) {
      const back = importPlcopenXml(damaged)
      expect(back.notes.join(' ')).toContain('incomplete simultaneous')
      expect(back.source.trim()).toBe('')
    }
  })

  it.each([
    ['qualifier="N"', 'qualifier="Other"', 'unsupported action qualifier'],
    ['qualifier="N"', 'qualifier="L"', 'needs a TIME duration'],
    ['qualifier="N"', 'qualifier="S" duration="T#5s"', 'cannot take a duration'],
    ['qualifier="N"', 'qualifier="D" duration="T#5s); Unknown(N"', 'invalid TIME duration'],
    ['qualifier="N"', 'qualifier="L" duration="DwellTime); Unknown(N"', 'invalid TIME duration'],
    ['qualifier="N"', 'qualifier="SD" duration="DwellTime //"', 'invalid TIME duration'],
    ['qualifier="N"', 'qualifier="DS" duration="DwellTime + T#5s"', 'invalid TIME duration'],
    ['qualifier="N"', 'qualifier="D" duration="Dwell[GetIndex()]"', 'invalid TIME duration'],
    ['initialStep="true"', 'initialStep="0"', 'at least one initial step'],
    ['initialStep="false"', 'initialStep="maybe"', 'invalid initialStep'],
    ['<SFC>', '<SFC><simultaneousDivergence localId="100"/>', 'simultaneousDivergence'],
    ['refLocalId="1"', 'refLocalId="900"', 'broken link'],
    ['Go AND', 'TRUE; END_TRANSITION Go AND', 'unexpected text'],
    ['Moving := FALSE;', 'END_ACTION INITIAL_STEP Oops : END_STEP', 'END_ACTION'],
    ['targetName="Ready"', 'targetName="Lost"', 'unknown step'],
  ])('reports an unsupported %s and leaves out the entire POU', (before, after, message) => {
    const imported = importPlcopenXml(toPlcopenXml(line).replace(before, after))
    expect(imported.notes.join(' ')).toContain(message)
    expect(imported.source.trim()).toBe('')
  })
})
