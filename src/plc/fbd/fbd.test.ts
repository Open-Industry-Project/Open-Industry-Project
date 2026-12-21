import { describe, expect, it } from 'vitest'
import { diagnostics } from '../diagnostics'
import { readDiagrams } from '../diagrams'
import { compile } from '../compile'

const program = `VAR_INPUT Eye, Run : BOOL; END_VAR
VAR Alarm, Clear, Active : BOOL; Delay : TON; Age : TIME; END_VAR
FBD
  (* Only count a blockage while the belt runs. *)
  Active := Eye AND Run;
  Delay(IN := Active, PT := T#200ms, Q => Alarm, ET => Age);
  Clear := NOT Alarm;
END_FBD`

describe('FBD box order, pins and typed wires', () => {
  it('keeps timer state in the controller and reads the outputs on the same scan', () => {
    const p = compile(program)
    const scans = [false, true, true, true, false].map((Run) => ({ dt: 0.1, in: { Run, Eye: true } }))
    const observe = (): unknown[][] => scans.map(({ dt, in: inputs }) => {
      p.setInput('Eye', inputs.Eye)
      p.setInput('Run', inputs.Run)
      p.scan(dt)
      return [p.get('Active'), p.get('Alarm'), p.get('Clear'), p.get('Age')]
    })
    const first = observe()
    expect(first).toEqual([
      [false, false, true, 0], [true, false, true, 0], [true, false, true, 100],
      [true, true, false, 200], [false, false, true, 0],
    ])
    p.restart!()
    expect(observe()).toEqual(first)
  })

  it('retains the previous value across a feedback wire until the assignment runs', () => {
    const p = compile(`VAR Count, Old, Current : INT; END_VAR
      FBD Old := Count; Count := Count + 1; Current := Count; END_FBD;`)
    for (let i = 0; i < 4; i++) {
      p.scan(0.01)
      expect([p.get('Old'), p.get('Current')]).toEqual([i, i + 1])
    }
  })

  it('keeps pin and box positions in the original source, including nested expressions and typed literals', () => {
    const text = `VAR x, y, z : INT; s : STRING; END_VAR
      FBD
        z := ((MAX(x, y) + INT#-3));
        s := CONCAT('a,)', LEFT('abc', 2), '!');
        y := LIMIT(MX := 20, MN := 1, IN := x);
      END_FBD`
    const section = readDiagrams(text).fbd[0]!
    expect(section.blocks.map((b) => [b.name, b.inputs.map((p) => [p.name, p.text])])).toEqual([
      ['ADD', [['IN1', 'MAX(x, y)'], ['IN2', 'INT#-3']]],
      ['CONCAT', [['IN1', "'a,)'"], ['IN2', "LEFT('abc', 2)"], ['IN3', "'!'"]]],
      ['LIMIT', [['MX', '20'], ['MN', '1'], ['IN', 'x']]],
    ])
    for (const box of section.blocks) {
      expect(text.slice(box.start, box.end)).toBe(box.text)
      for (const p of [...box.inputs, ...box.outputs]) expect(text.slice(p.start, p.end)).toBe(p.text)
    }
    const boxes = readDiagrams(program).fbd[0]!.blocks
    expect(boxes[0]!.comment).toContain('blockage')
    expect(boxes[1]).toMatchObject({ kind: 'call', instance: 'Delay', name: 'TON' })
    expect(boxes[1]!.outputs.map((p) => [p.name, p.text])).toEqual([['Q', 'Alarm'], ['ET', 'Age']])
  })

  it('resolves local and global instances, and positional user function names', () => {
    const text = `VAR_GLOBAL Timer : TON; END_VAR
      FUNCTION Scale : INT VAR_INPUT Factor : INT; END_VAR FBD Scale := Factor * 2; END_FBD END_FUNCTION
      FUNCTION_BLOCK Box VAR Timer : TP; END_VAR FBD Timer(IN := TRUE, PT := T#1s); END_FBD END_FUNCTION_BLOCK
      VAR N : INT; END_VAR FBD Timer(IN := TRUE, PT := T#1s); N := Scale(2); END_FBD`
    const sections = readDiagrams(text).fbd
    expect(sections.map((s) => [s.pou, s.blocks[0]!.name])).toEqual([['Scale', 'MUL'], ['Box', 'TP'], ['', 'TON']])
    expect(sections[2]!.blocks[1]!.inputs[0]!.name).toBe('Factor')
  })

  it('diagnoses the bad operand in the source and keeps subsequent boxes in the tolerant parse', () => {
    const bad = program.replace('T#200ms', 'Missing')
    expect(diagnostics(bad)[0]!.pos.offset).toBe(bad.indexOf('Missing'))
    expect(() => compile(program.replace('T#200ms', 'TRUE'))).toThrow(/TIME/)
    const positional = program.replace('IN := Active', 'Active')
    expect(diagnostics(positional)[0]!.message).toMatch(/name each FBD pin/)
    expect(readDiagrams(positional).fbd[0]!.blocks.map((b) => b.name)).toEqual(['AND', 'NOT'])
    expect(() => compile('FBD IF TRUE THEN END_IF; END_FBD')).toThrow(/FBD assignment/)
    expect(() => compile('FBD a := TRUE;')).toThrow(/END_FBD/)
  })

  it('accepts an empty sheet and keeps FBD usable as an ordinary variable in ST', () => {
    expect(readDiagrams('FBD END_FBD').fbd[0]!.blocks).toEqual([])
    expect(readDiagrams('VAR FBD : BOOL; END_VAR FBD := TRUE;').fbd).toEqual([])
  })
})
