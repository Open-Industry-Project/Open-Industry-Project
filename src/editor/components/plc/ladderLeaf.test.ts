import { describe, expect, it } from 'vitest'
import { compile } from '../../../plc/compile'
import { isBranch, type RungElementOf } from '../../../plc/ladder/ladderEdit'
import { renameTag } from '../../../plc/tags'
import { LADDER, type ValueOf } from './ladderLeaf'
import type { TagValue } from '../../../plc/types'

const leaves = <L>(els: readonly RungElementOf<L>[]): L[] => els.flatMap((el) => (isBranch(el) ? el.paths.flatMap((p) => leaves(p)) : [el as L]))
const image = (values: Record<string, TagValue>): ValueOf => (text) => values[text.trim()]

describe('the ladder leaf', () => {
  const SRC = `VAR
  Go, Stop, Lamp : BOOL;
  T1 : TON;
  N : INT;
END_VAR
LADDER
  |Go| |/Stop| (Lamp);
  |Lamp| T1(IN, PT := T#2s) (Stop);
  GT(IN1 := N, IN2 := 3, OUT) (S Lamp);
  |Go| T1(IN, PT := T#2s, Q => Lamp);
END_LADDER
`
  const [r] = LADDER.read(SRC, [])
  const rung = (i: number) => leaves(r!.rungs[i]!.elements)

  it('inserts a comparison and follows its output as the input changes', () => {
    const made = LADDER.insert(SRC, 0, { rung: 0, trail: [0] }, 'GT')!
    expect(made.source).toContain('|Go| GT(IN1 := ?, IN2 := ?, OUT) |/Stop| (Lamp);')
    const source = made.source.replace('IN1 := ?, IN2 := ?', 'IN1 := N, IN2 := 2')
    const item = leaves(LADDER.read(source, [])[0]!.rungs[0]!.elements)[1]!
    const p = compile(source)
    p.setInput('N', 3)
    p.setInput('Go', true)
    p.scan(0.01)
    expect(LADDER.powerOut(item, true, image(p.watch))).toBe(true)
    p.setInput('N', 1)
    p.scan(0.01)
    expect(LADDER.powerOut(item, true, image(p.watch))).toBe(false)
  })

  it('power flows through contacts from the image, and stops at an open one', () => {
    const [go, stop] = rung(0)
    const v = image({ Go: true, Stop: false })
    expect(LADDER.powerOut(go!, true, v)).toBe(true)
    expect(LADDER.powerOut(stop!, true, v)).toBe(true)
    expect(LADDER.powerOut(go!, true, image({ Go: false }))).toBe(false)
    expect(LADDER.powerOut(go!, null, v)).toBeNull()
  })

  it('a field written: the program text changes there, and text the language cannot read is refused', () => {
    const at = { rung: 0, trail: [0] }
    const wrote = LADDER.writeField(SRC, 0, at, 0, 'Stop')
    expect('source' in wrote && wrote.source.includes('|Stop| |/Stop| (Lamp);')).toBe(true)
    expect('error' in LADDER.writeField(SRC, 0, at, 0, 'a b c')).toBe(true)
  })

  it('renames the timer in the selected POU and all its uses, leaving another POU and comments alone', () => {
    const first = `FUNCTION_BLOCK FirstLine
VAR Go, Motor : BOOL; T1 : TON; END_VAR
LADDER
  |Go| T1(IN, PT := T#2s) (Motor);
END_LADDER
END_FUNCTION_BLOCK
`
    const second = `PROGRAM SecondLine
(* T1 : TON *)
VAR Go, Motor : BOOL; T1 : TON; END_VAR
LADDER
  |Go| t1(IN, PT := T#2s) (Motor);
  |T1.Q| (Go);
END_LADDER
END_PROGRAM
`
    const source = first + second
    expect(() => compile(source)).not.toThrow()
    const edit = LADDER.writeField(source, 1, { rung: 0, trail: [1] }, 0, 'Delay')
    if (!('rename' in edit)) throw new Error('Expected a declaration rename')
    const { scope, from, to } = edit.rename
    expect(from).toBe('T1')
    const result = renameTag(source, scope, from, to)
    if (result.error !== null) throw new Error(result.error)
    expect(result.source).toBe(first + second.replace('; T1 :', '; Delay :').replace('t1(IN', 'Delay(IN').replace('T1.Q', 'Delay.Q'))
    expect(() => compile(result.source)).not.toThrow()
  })

  it('choosing another visible timer changes this box alone', () => {
    const source = SRC.replace('T1 : TON;', 'T1, Delay : TON;')
    const edit = LADDER.writeField(source, 0, { rung: 1, trail: [1] }, 0, 'delay')
    expect(edit).toEqual({ source: source.replace('T1(IN', 'delay(IN') })
  })

  it('a name declared only in another POU is free for a local block instance', () => {
    const source = `FUNCTION_BLOCK Relay
VAR_INPUT Enable : BOOL; END_VAR
VAR_OUTPUT Done : BOOL; END_VAR
VAR Delay : TON; END_VAR
END_FUNCTION_BLOCK
PROGRAM Main
VAR Motor : Relay; END_VAR
LADDER
  Motor(Enable);
END_LADDER
END_PROGRAM`
    expect(LADDER.writeField(source, 0, { rung: 0, trail: [0] }, 0, 'Delay')).toEqual({
      rename: { scope: { kind: 'pou', name: 'Main' }, from: 'Motor', to: 'Delay' },
    })
  })

  it('renames a timer inserted with a blank pin at controller scope', () => {
    const source = 'VAR T1 : TON; END_VAR\nLADDER\n  T1(IN, PT := ?);\nEND_LADDER\n'
    expect(LADDER.writeField(source, 0, { rung: 0, trail: [0] }, 0, 'Delay')).toEqual({
      rename: { scope: { kind: 'controller' }, from: 'T1', to: 'Delay' },
    })
  })
})
