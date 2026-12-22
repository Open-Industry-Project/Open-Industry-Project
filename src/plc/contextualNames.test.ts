import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { controllerDiagnostics } from './controller'

// Words that open a chart, a diagram or a declaration are not reserved. A variable may use one, and a keyword
// after it (`CASE Step OF`) must not make the compiler read the construct.
const NAMES = [
  'Step', 'Initial_Step', 'Action', 'Transition', 'Ladder', 'Fbd', 'Using', 'Extends', 'Ref_To', 'Property_Get',
  'Method', 'Interface', 'Class', 'Retain',
]

// The passes that read these words only run when the program also holds a diagram or a constant.
const MAINS = {
  'Structured Text': 'c := a;',
  ladder: 'LADDER |a| (c); END_LADDER',
  'function block diagram': 'FBD c := a; END_FBD',
  chart: `INITIAL_STEP Idle : Hold(N); END_STEP STEP Rest : END_STEP
TRANSITION FROM Idle TO Rest := FALSE; END_TRANSITION
ACTION Hold : c := a; END_ACTION`,
}

const program = (name: string, main: string, constant = '') => `FUNCTION_BLOCK Walk
${constant}
VAR ${name}, n : INT; END_VAR
VAR_OUTPUT Out : INT; END_VAR
CASE ${name} OF
  0: ${name} := 1;
  1: IF 1 = ${name} AND TRUE THEN ${name} := 5; END_IF;
  5: FOR n := ${name} TO 6 BY 1 DO Out := Out + ${name} MOD 3; END_FOR;
     REPEAT ${name} := ${name} + 1; UNTIL 8 = ${name} END_REPEAT;
END_CASE;
END_FUNCTION_BLOCK
PROGRAM Main
VAR a : BOOL := TRUE; c : BOOL; w : Walk; END_VAR
${main}
END_PROGRAM`

describe('a variable named after a contextual word', () => {
  for (const [kind, main] of Object.entries(MAINS)) {
    it.each(NAMES)(`compiles beside a ${kind} body: %s`, name => {
      expect(controllerDiagnostics(program(name, main), null)).toEqual({ source: [], controller: [] })
      const p = compile(program(name, main))
      p.scan(0.01)
      expect(p.get('c')).toBe(true)
    })
  }

  it.each([...NAMES, 'Ref'])('compiles beside a constant: %s', name => {
    const src = program(name, 'c := a;', 'VAR CONSTANT Limit : INT := 3; END_VAR')
    expect(controllerDiagnostics(src, null)).toEqual({ source: [], controller: [] })
  })

  it.each(NAMES)('keeps its value through CASE, FOR and REPEAT: %s', name => {
    const p = compile(`VAR ${name}, n, Sum : INT; c : BOOL; END_VAR
CASE ${name} OF
  0: ${name} := 1;
  1: IF 1 = ${name} AND TRUE THEN ${name} := 5; END_IF;
  5: FOR n := ${name} TO 6 BY 1 DO Sum := Sum + ${name} MOD 3; END_FOR;
     REPEAT ${name} := ${name} + 1; UNTIL 8 = ${name} END_REPEAT;
END_CASE;
LADDER |c| (/c); END_LADDER`)
    const seen = [1, 2, 3].map(() => (p.scan(0.01), [p.get(name), p.get('Sum')]))
    expect(seen).toEqual([[1, 0], [5, 0], [8, 4]])
  })

  it('still refuses a chart after a statement, and names it', () => {
    const { source } = controllerDiagnostics('VAR a : BOOL; END_VAR\na := TRUE;\nINITIAL_STEP Idle : END_STEP', null)
    expect(source[0]).toMatchObject({ pos: { line: 3 }, message: expect.stringContaining('INITIAL_STEP') as string })
  })
})
