import { describe, expect, it, vi } from 'vitest'
import { controllerCompiler } from './controllerCompiler'
import { sourceWords, valueRefs } from './sourceFacts'
import { udtError } from './udt'
import { blockNameError } from './document'

// a text big enough for the lexer's own memo (16 KB), as the programs this is for are
const PAD = Array.from({ length: 600 }, (_, i) => `  Pad${i} : DINT; (* padding ${i} *)`).join('\n')
const PROGRAM = `TYPE
  Zone : STRUCT
    Busy : BOOL;
  END_STRUCT;
END_TYPE

FUNCTION_BLOCK Fill
VAR_INPUT
  Go : BOOL;
END_VAR
VAR_OUTPUT
  Done : BOOL;
END_VAR
Done := Go;
END_FUNCTION_BLOCK

PROGRAM Line
VAR
  Count : INT;
  Gate : Zone;
${PAD}
END_VAR
LADDER
  |Gate.Busy| (Gate.Busy);
END_LADDER
END_PROGRAM
`

describe('sourceWords', () => {
  it('folds identifiers, keeps keywords apart, and answers an edited text afresh', () => {
    const before = sourceWords(PROGRAM)!
    expect(before.idents.has('COUNT')).toBe(true)
    expect(before.idents.has('END_VAR')).toBe(false)
    expect(before.words.has('END_VAR')).toBe(true)
    expect(before.idents.has('ADDED')).toBe(false)
    const edited = PROGRAM.replace('Count : INT;', 'Count : INT;\n  Added : BOOL;')
    const after = sourceWords(edited)!
    expect(after.idents.has('ADDED')).toBe(true)
    // ...and the text before the edit still has its own answer (an undo lands on it)
    expect(sourceWords(PROGRAM)!.idents.has('ADDED')).toBe(false)
  })

  it('returns null for an unterminated comment', () => {
    const broken = `${PROGRAM}\n(* never closed`
    expect(sourceWords(broken)).toBeNull()
  })
})

describe('the validators a dialog runs per keystroke answer from the facts', () => {
  it('udtError: a used name is refused, a free one is not, and an edit changes the answer', () => {
    const draft = (name: string): { name: string; members: { name: string; type: string }[] } => ({ name, members: [{ name: 'A', type: 'BOOL' }] })
    expect(udtError(PROGRAM, draft('Count'))).toMatch(/already used/)
    expect(udtError(PROGRAM, draft('END_VAR'))).toMatch(/already used/) // (a keyword is a word the text spells too)
    expect(udtError(PROGRAM, draft('Fresh'))).toBeNull()
    expect(udtError(PROGRAM.replace('Count : INT;', 'Count : INT;\n  Fresh : BOOL;'), draft('Fresh'))).toMatch(/already used/)
    expect(udtError(PROGRAM, draft('Zone'), 'Zone')).toBeNull() // its own name, while editing it
  })

  it('does not walk the program again for the second keystroke', () => {
    udtError(PROGRAM, { name: 'Fre', members: [{ name: 'A', type: 'BOOL' }] })
    const spy = vi.spyOn(controllerCompiler()!, 'sourceWords')
    udtError(PROGRAM, { name: 'Fres', members: [{ name: 'A', type: 'BOOL' }] })
    blockNameError(PROGRAM, 1, 'Fres')
    expect(spy.mock.calls.filter(([text]) => text === PROGRAM)).toHaveLength(0)
    spy.mockRestore()
  })

  it('blockNameError: used / free / unlexable', () => {
    expect(blockNameError(PROGRAM, 1, 'Count')).toMatch(/already used/)
    expect(blockNameError(PROGRAM, 1, 'fill')).toBeNull() // re-spelling itself
    expect(blockNameError(PROGRAM, 1, 'Fresh')).toBeNull()
  })
})

describe('valueRefs (inline value overlay anchors)', () => {
  it('skips comments and keywords/types, keeps every use of a variable', () => {
    const src = 'VAR x : BOOL; END_VAR\n(* x here *) x := x AND TRUE; // x there'
    expect(valueRefs(src).map((r) => r.name)).toEqual(['x', 'x', 'x'])
  })

  it('collapses an FB member access into one reference spanning inst..member', () => {
    const refs = valueRefs('Lamp := OnDelay.Q;')
    expect(refs).toEqual([
      { name: 'Lamp', from: 0, to: 4 },
      { name: 'OnDelay.Q', from: 8, to: 17 }, // box anchored just after '.Q'
    ])
  })

  it('keeps AND/NOT as keywords, not references, around a member access', () => {
    const names = valueRefs('Lamp := OnDelay.Q AND NOT Stop;').map((r) => r.name)
    expect(names).toEqual(['Lamp', 'OnDelay.Q', 'Stop'])
  })

  it('returns [] for a source that cannot be lexed', () => {
    expect(valueRefs('a := @bad;')).toEqual([]) // '@' is not a valid character
  })
})
