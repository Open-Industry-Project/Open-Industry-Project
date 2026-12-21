import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { joinProgramFiles } from '../core/project/projectFolder'
import { compile } from './compile'
import { addBlock } from './document'
import { exportProgram, toPlcopenXml } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { programFiles } from './programFiles'

const example = (name: string) => readFileSync(new URL(`../../examples/${name}`, import.meta.url), 'utf8')

function versions(name: string, reference: string) {
  const source = example(`plc/${name}`)
  const xml = importPlcopenXml(toPlcopenXml(source))
  expect(xml.notes).toEqual([])
  const st = importIecText(exportProgram(source, 'iec-text').content).source
  expect(st).not.toMatch(/\b(?:INITIAL_STEP|END_FBD)\b/)
  return [example(`projects/${reference}/plc/program.st`), source, xml.source, st].map(compile)
}

describe('the diagram examples and their ST references', () => {
  it('waits for both packing stations before counting each carton', () => {
    const source = example('plc/parallel.sfc')
    const xml = importPlcopenXml(toPlcopenXml(source))
    expect(xml.notes).toEqual([])
    for (const text of [source, xml.source, importIecText(exportProgram(source, 'iec-text').content).source]) {
      const p = compile(text)
      const advance = (n: number) => {
        for (let i = 0; i < n; i++) p.scan(0.1)
        return ['Feeding', 'Printing', 'Cartons', 'Labels', 'Packed'].map(key => p.get(key))
      }
      expect(advance(1)).toEqual([true, true, 0, 0, 0])
      expect(advance(20)).toEqual([false, true, 1, 0, 0])
      expect(advance(10)).toEqual([false, false, 1, 1, 0])
      expect(advance(1)).toEqual([false, false, 1, 1, 0])
      expect(advance(1)).toEqual([false, false, 1, 1, 1])
      expect(p.get('FeedTime')).toBe(2000)
      expect(p.get('PrintTime')).toBe(3000)
      expect(advance(42)).toEqual([false, false, 2, 2, 2])
    }
  })

  it('matches every gantry command on a round trip, including vacuum timing', () => {
    const programs = versions('gantry.sfc', 'gantry-motion')
    const [original, ...copies] = programs
    const names = ['Enable', 'Execute', 'TargetX', 'TargetY', 'TargetZ', 'Vacuum', 'Cycles']
    for (let scan = 0; scan < 2200; scan++) {
      for (const p of programs) p.scan(0.01)
      for (const key of names) {
        const want = original!.get(key)
        for (const p of copies) {
          const got = p.get(key)
          if (got !== want) expect(got, `scan ${scan} ${key}`).toBe(want)
        }
      }
    }
    expect(original!.get('Cycles')).toBe(1)
  })

  it('counts only moving time and matches the alarm latch, reset and re-trip', () => {
    const programs = versions('jam.fbd', 'jam-detect')
    const alarms: boolean[] = []
    for (let i = 0; i < 100; i++) {
      for (const p of programs) {
        p.setInput('Start', true)
        p.setInput('Stop', i === 10)
        p.setInput('Eye', i < 80)
        p.setInput('Reset', i === 45 || i === 85)
        p.scan(0.1)
      }
      for (const key of ['JamAlarm', 'BeltRun', 'Infeed']) {
        const [expected, ...values] = programs.map(p => p.get(key))
        expect(values, `scan ${i} ${key}`).toEqual([expected, expected, expected])
      }
      const alarm = !!programs[0]!.get('JamAlarm')
      if (alarm !== alarms.at(-1)) alarms.push(alarm)
    }
    expect(alarms).toEqual([false, true, false, true, false])
  })
})

describe('mixed PLC projects', () => {
  it('keeps one source file per POU and exchanges all four representations together', () => {
    const text = `FUNCTION_BLOCK Permission
VAR_INPUT Enabled : BOOL; END_VAR
VAR_OUTPUT Ready : BOOL; END_VAR
FBD
  Ready := Enabled AND TRUE;
END_FBD
END_FUNCTION_BLOCK

FUNCTION_BLOCK Sequence
VAR_INPUT Go : BOOL; END_VAR
VAR_OUTPUT Running : BOOL; END_VAR
INITIAL_STEP Rest : END_STEP
STEP Active : Drive(N); END_STEP
TRANSITION FROM Rest TO Active := Go; END_TRANSITION
ACTION Drive : Running := TRUE; END_ACTION
END_FUNCTION_BLOCK

FUNCTION_BLOCK Relay
VAR_INPUT In : BOOL; END_VAR
VAR_OUTPUT Out : BOOL; END_VAR
LADDER
  |In| (Out);
END_LADDER
END_FUNCTION_BLOCK

VAR_INPUT Start : BOOL; END_VAR
VAR_OUTPUT Motor : BOOL; END_VAR
VAR CheckIt : Permission; Lane : Sequence; Coil : Relay; END_VAR
CheckIt(Enabled := Start);
Lane(Go := CheckIt.Ready);
Coil(In := Lane.Running);
Motor := Coil.Out;`
    const files = programFiles(text)
    expect(files.map(f => f.name)).toEqual(['Permission.fbd', 'Sequence.sfc', 'Relay.ld', 'program.st'])
    const folder = joinProgramFiles(files.map(f => f.text))
    const xml = exportProgram(folder, 'plcopen-xml').content
    for (const tag of ['ST', 'LD', 'SFC', 'FBD']) expect(xml).toContain(`<${tag}>`)
    const back = importPlcopenXml(xml)
    expect(back.notes).toEqual([])
    for (const src of [folder, back.source, importIecText(exportProgram(folder, 'iec-text').content).source]) {
      const p = compile(src)
      p.setInput('Start', true)
      p.scan(0.01)
      expect(p.get('Motor')).toBe(false)
      p.scan(0.01)
      expect(p.get('Motor')).toBe(true)
    }
  })

  it('every new diagram starts with a runnable body', () => {
    for (const kind of ['sfcProgram', 'fbdProgram', 'sfcFunctionBlock', 'fbdFunctionBlock'] as const) {
      const { source } = addBlock('', kind)
      expect(() => compile(source), kind).not.toThrow()
    }
  })
})
