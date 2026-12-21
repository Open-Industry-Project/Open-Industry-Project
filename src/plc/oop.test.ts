// IEC 3rd-edition object orientation on function blocks, and references: METHOD, INTERFACE, EXTENDS, REF_TO.
// The semantics each test pins, and why, are in docs/st-conformance.md ("Object orientation"); the goldens an external
// compiler also reads are in conformanceCases.ts.

import { describe, expect, it } from 'vitest'
import { diagnostics } from './diagnostics'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'
import { aliasesOfProgram } from './link/plcLink'
import { checkScans } from './scanEngineOracle'
import type { TagValue } from './types'

function run(src: string, scans: number, want: Record<string, TagValue>, inputs: Record<string, TagValue> = {}): void {
  const steps = Array.from({ length: scans }, (_, i) => ({
    in: inputs, dt: 0.1, expect: i === scans - 1 ? want : undefined,
  }))
  expect(checkScans(src, steps)).toMatchObject({ scans, diffs: [], fault: null })
}

function faults(src: string, message: RegExp, scans = 1): void {
  const p = compile(src)
  expect(() => {
    for (let i = 0; i < scans; i++) p.scan(0.1)
  }).toThrow(message)
}

/** The first error a program is refused with. */
function refusal(src: string): string {
  return diagnostics(src).find((d) => d.severity === undefined)?.message ?? '(accepted)'
}

describe('CLASS and namespace bindings', () => {
  const library = `NAMESPACE Plant
  INTERFACE ICounter
    METHOD Advance : DINT
      VAR_INPUT amount : DINT; END_VAR
    END_METHOD
  END_INTERFACE
  CLASS Counter IMPLEMENTS ICounter
    VAR PRIVATE count : DINT := 1; END_VAR
    METHOD PUBLIC Advance : DINT
      VAR_INPUT amount : DINT; END_VAR
      count := count + amount;
      Advance := count;
    END_METHOD
  END_CLASS
  NAMESPACE Line
    CLASS FINAL DoubleCounter EXTENDS Counter
      METHOD PUBLIC OVERRIDE Advance : DINT
        VAR_INPUT amount : DINT; END_VAR
        Advance := SUPER^.Advance(amount * 2);
      END_METHOD
    END_CLASS
  END_NAMESPACE
END_NAMESPACE`

  it('shares method dispatch between an interface, an inherited CLASS and its reference, on two independent instances', () => {
    run(`${library}
PROGRAM Main
USING Plant;
VAR feed : Line.DoubleCounter; other : Plant.Counter; count : ICounter; refCount : REF_TO Counter; a, b, c : DINT; END_VAR
count := feed;
refCount := REF(feed);
a := count.Advance(amount := 2);
b := refCount^.Advance(3);
c := other.Advance(1);
END_PROGRAM`, 3, { a: 25, b: 31, c: 4 })
  })

  it('uses distinct type and function definitions with the same short name and preserves local object calls', () => {
    run(`NAMESPACE East
TYPE Count : DINT; END_TYPE
FUNCTION Scale : Count VAR_INPUT n : Count; END_VAR Scale := n * 2; END_FUNCTION
FUNCTION_BLOCK Line VAR_OUTPUT n : Count; END_VAR n := Scale(n + 1); END_FUNCTION_BLOCK
END_NAMESPACE
NAMESPACE West
FUNCTION Scale : INT VAR_INPUT n : INT; END_VAR Scale := n + 10; END_FUNCTION
CLASS Box
  VAR PUBLIC n : INT; END_VAR
  METHOD Scale : INT VAR_INPUT x : INT; END_VAR Scale := n + x; END_METHOD
END_CLASS
END_NAMESPACE
USING East;
VAR belt : Line; other : West.Box; a, b : DINT; END_VAR
belt();
a := belt.n + WEST.Scale(n := 3);
other.n := 3;
b := other.Scale(4) + eAst.Scale(5);`, 2, { a: 19, b: 17 })
  })

  it('scopes imported enumeration members, qualified values and CASE labels', () => {
    run(`NAMESPACE LeftLine TYPE Mode : (Idle, Run); END_TYPE END_NAMESPACE
NAMESPACE RightLine TYPE Mode : (Idle, Run); END_TYPE END_NAMESPACE
USING LeftLine;
VAR l : Mode := Run; r : RightLine.Mode := RightLine.Mode#Idle; ok : BOOL; END_VAR
CASE r OF RightLine.Mode#Idle: ok := l = Mode#Run; END_CASE;`, 1, { ok: true })
  })

  it('reports unresolved and ambiguous imports at the authored locations', () => {
    const unknown = `${library}\nUSING Plant.Missing;`
    expect(diagnostics(unknown)[0]).toMatchObject({ message: expect.stringMatching(/unknown namespace/), pos: { offset: unknown.indexOf('Plant.Missing') } })
    const ambiguous = `${library}\nNAMESPACE Other CLASS Counter END_CLASS END_NAMESPACE\nUSING Plant, Other; VAR c : Counter; END_VAR`
    expect(refusal(ambiguous)).toMatch(/ambiguous.*Plant.Counter.*Other.Counter/)
    expect(refusal(`${library}\nVAR c : Wrong.Counter; END_VAR`)).toMatch(/Wrong.Counter/)
    expect(refusal(`${library}\nVAR c : Counter; END_VAR`)).toMatch(/unknown type 'Counter'/)
  })

  it('rejects a class body, a cyclic call, mismatched bases, inaccessible fields and block parameters', () => {
    expect(refusal('CLASS Pump VAR n : INT; END_VAR n := 1; END_CLASS')).toMatch(/CLASS contains fields/)
    expect(refusal('CLASS Pump VAR_INPUT go : BOOL; END_VAR END_CLASS')).toMatch(/CLASS declares fields/)
    expect(refusal('CLASS Pump END_CLASS VAR p : Pump; END_VAR p();')).toMatch(/no callable body/)
    expect(refusal('CLASS Pump END_CLASS FUNCTION_BLOCK Motor EXTENDS Pump END_FUNCTION_BLOCK')).toMatch(/only extend another FUNCTION_BLOCK/)
    expect(refusal('FUNCTION_BLOCK Motor END_FUNCTION_BLOCK CLASS Pump EXTENDS Motor END_CLASS')).toMatch(/only extend another CLASS/)
    expect(refusal('CLASS A END_CLASS CLASS B EXTENDS A METHOD Start SUPER^(); END_METHOD END_CLASS')).toMatch(/no body/)
    expect(refusal(`${library}\nVAR c : Plant.Counter; END_VAR c.count := 1;`)).toMatch(/PRIVATE/)
    expect(refusal(`${library}\nCLASS Derived EXTENDS Plant.Counter METHOD Reset count := 0; END_METHOD END_CLASS`)).toMatch(/PRIVATE/)
  })
})

describe('METHOD', () => {
  it('runs on its instance, with named or positional arguments, and returns its result', () => {
    run(
      `FUNCTION_BLOCK Acc
  VAR n : INT; END_VAR
  METHOD Put : INT
    VAR_INPUT v : INT; END_VAR
    n := n + v;
    Put := n;
  END_METHOD
  METHOD Reset
    n := 0;
  END_METHOD
END_FUNCTION_BLOCK
VAR a : Acc; b : Acc; r1 : INT; r2 : INT; r3 : INT; END_VAR
r1 := a.Put(v := 3);
r2 := a.Put(4);
b.Reset();
r3 := b.Put(10) + a.Put(1);`,
      1,
      { r1: 3, r2: 7, r3: 18 },
    )
  })

  it("keeps nothing of its own between calls: its variables start over, an input left out at its initial value", () => {
    run(
      `FUNCTION_BLOCK M
  METHOD Count : INT
    VAR_INPUT step : INT := 5; END_VAR
    VAR t : INT; END_VAR
    t := t + step;
    Count := t;
  END_METHOD
END_FUNCTION_BLOCK
VAR m : M; a : INT; b : INT; c : INT; END_VAR
a := m.Count(step := 1);
b := m.Count(step := 1);
c := m.Count();`,
      2,
      { a: 1, b: 1, c: 5 },
    )
  })

  it('binds outputs with => and reads and writes VAR_IN_OUT through, scalar and array', () => {
    run(
      `FUNCTION_BLOCK M
  VAR total : DINT; END_VAR
  METHOD Split : BOOL
    VAR_INPUT v : INT; END_VAR
    VAR_OUTPUT twice : INT; neg : INT; END_VAR
    VAR_IN_OUT acc : INT; tab : ARRAY [1..3] OF INT; END_VAR
    twice := v * 2;
    neg := -v;
    acc := acc + v;
    tab[2] := tab[2] + 1;
    total := total + v;
    Split := v > 2;
  END_METHOD
END_FUNCTION_BLOCK
VAR m : M; t : INT; n : INT; acc : INT := 10; arr : ARRAY [1..3] OF INT; big : BOOL; END_VAR
big := m.Split(v := 3, twice => t, neg => n, acc := acc, tab := arr);
m.Split(v := 1, acc := acc, tab := arr);`,
      1,
      { t: 6, n: -3, acc: 14, 'arr[2]': 2, big: true },
    )
  })

  it('reads and writes a STRING VAR_IN_OUT through: a variable, a struct field, an array element, by name and by position', () => {
    run(
      `TYPE Rec : STRUCT n : INT; s : STRING[10]; END_STRUCT; END_TYPE
FUNCTION_BLOCK Box
  VAR calls : INT; END_VAR
  METHOD Tag : INT
    VAR_INPUT mark : STRING[2]; END_VAR
    VAR_IN_OUT s : STRING[10]; END_VAR
    s := CONCAT(s, mark);
    calls := calls + 1;
    Tag := LEN(s);
  END_METHOD
END_FUNCTION_BLOCK
VAR b : Box; t : STRING[10] := 'a'; r : Rec; a : ARRAY [1..3] OF STRING[10]; i : INT := 2; n : INT; full : STRING[10] := '123456789'; END_VAR
n := b.Tag(mark := 'x', s := t);
b.Tag('y', t);
b.Tag(mark := 'r', s := r.s);
b.Tag(mark := 'e', s := a[i]);
i := 3;
b.Tag(mark := 'zz', s := a[i]);
b.Tag(mark := 'zz', s := full);`,
      2,
      // the second scan appends again; a text past the parameter's ten characters is cut, as any store cuts it
      { t: 'axyxy', 'r.s': 'rr', 'a[2]': 'e', 'a[3]': 'zzezz', full: '123456789z', n: 4 },
    )
  })

  it("reaches its block's variables, calls the block's other methods by bare name or through THIS, and THIS reaches past a local of the same name", () => {
    run(
      `FUNCTION_BLOCK M
  VAR n : INT := 1; k : INT := 100; END_VAR
  METHOD Peek : INT
    Peek := n;
  END_METHOD
  METHOD Bump : INT
    VAR k : INT := 7; END_VAR
    n := n + k;
    THIS.k := THIS.k + 1;
    Bump := Peek() + THIS.Peek() + THIS.n;
  END_METHOD
  METHOD GetK : INT
    GetK := k;
  END_METHOD
END_FUNCTION_BLOCK
VAR m : M; r : INT; kk : INT; END_VAR
r := m.Bump();
kk := m.GetK();`,
      1,
      { r: 24, kk: 101 },
    )
  })

  it('is called from the block\'s own body, and its timers and blocks are the instance\'s', () => {
    run(
      `FUNCTION_BLOCK Gate
  VAR_INPUT go : BOOL; END_VAR
  VAR_OUTPUT open : BOOL; END_VAR
  VAR t : TON; END_VAR
  METHOD Tick
    t(IN := go, PT := T#300ms);
    open := t.Q;
  END_METHOD
  Tick();
END_FUNCTION_BLOCK
VAR g : Gate; o : BOOL; END_VAR
g(go := TRUE, open => o);`,
      5,
      { o: true },
    )
  })

  it('returns a STRING, an enumeration and REAL, and RETURN ends it', () => {
    run(
      `TYPE Mode : (Idle, Busy); END_TYPE
FUNCTION_BLOCK M
  VAR label : STRING[8] := 'motor'; END_VAR
  METHOD Name : STRING[8]
    Name := label;
  END_METHOD
  METHOD State : Mode
    VAR_INPUT x : INT; END_VAR
    State := Idle;
    IF x > 0 THEN State := Busy; RETURN; END_IF;
    State := Idle;
  END_METHOD
  METHOD Half : REAL
    VAR_INPUT x : REAL; END_VAR
    Half := x / 2.0;
  END_METHOD
END_FUNCTION_BLOCK
VAR m : M; s : STRING[8]; st : Mode; h : REAL; END_VAR
s := m.Name();
st := m.State(x := 3);
h := m.Half(x := 3.0);`,
      1,
      { s: 'motor', st: 1, h: 1.5 },
    )
  })

  it('may call itself, each call with variables of its own, and one that never stops faults the scan', () => {
    run(
      `FUNCTION_BLOCK F
  METHOD Fact : DINT
    VAR_INPUT n : DINT; END_VAR
    VAR mine : DINT; END_VAR
    mine := n;
    IF n <= 1 THEN Fact := 1; RETURN; END_IF;
    Fact := Fact(n := n - 1) * mine;
  END_METHOD
END_FUNCTION_BLOCK
VAR f : F; r : DINT; END_VAR
r := f.Fact(n := 10);`,
      1,
      { r: 3628800 },
    )
    faults(
      `FUNCTION_BLOCK F
  METHOD Down : INT
    VAR_INPUT n : INT; END_VAR
    Down := Down(n := n + 1);
  END_METHOD
END_FUNCTION_BLOCK
VAR f : F; r : INT; END_VAR
r := f.Down(n := 0);`,
      /method calls nested deeper than 64/,
    )
  })

  it('evaluates nested method arguments on the selected block instances', () => {
    run(
      `FUNCTION_BLOCK Acc
  VAR n : INT; END_VAR
  METHOD Put : INT
    VAR_INPUT v : INT; END_VAR
    n := n + v;
    Put := n;
  END_METHOD
END_FUNCTION_BLOCK
VAR z : ARRAY [1..3] OF Acc; i : INT; r : INT; END_VAR
FOR i := 1 TO 3 DO
  z[i].Put(v := i * 10);
END_FOR;
r := z[1].Put(v := z[2].Put(v := 1) + z[3].Put(1));`,
      1,
      { r: 62 },
    )
  })

  it('refuses what a method cannot be or do here', () => {
    expect(refusal(`FUNCTION_BLOCK M
  METHOD Go
  END_METHOD
END_FUNCTION_BLOCK
VAR m : M; x : INT; END_VAR
x := m.Go();`)).toMatch(/'Go' returns nothing/)
    expect(refusal(`FUNCTION_BLOCK M
  METHOD Go
    VAR t : TON; END_VAR
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/holds a function-block instance/)
    expect(refusal(`FUNCTION_BLOCK M
  METHOD Go
  END_METHOD
END_FUNCTION_BLOCK
VAR m : M; END_VAR
m.Stop();`)).toMatch(/'M' has no method 'Stop'/)
    expect(refusal(`FUNCTION_BLOCK M
  VAR Go : INT; END_VAR
  METHOD Go
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/cannot share its name/)
    expect(refusal(`FUNCTION_BLOCK M
  METHOD PRIVATE Inner : INT
    Inner := 1;
  END_METHOD
END_FUNCTION_BLOCK
VAR m : M; x : INT; END_VAR
x := m.Inner();`)).toMatch(/PRIVATE to 'M'/)
    expect(refusal('VAR x : INT; END_VAR\nx := THIS.y;')).toMatch(/THIS is the instance/)
    // a standard function's name is refused for a method (ADD, MOVE): a target may read it as the function
    expect(refusal(`FUNCTION_BLOCK M
  METHOD Add : INT
    Add := 1;
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/'Add' is the name of the standard function ADD/)
  })
})

describe('what IEC 61131-3 does not have, refused by name with the IEC form to write', () => {
  it('PROPERTY, in a block, in an interface and in statement position', () => {
    expect(refusal(`FUNCTION_BLOCK Motor
  VAR spd : INT; END_VAR
  PROPERTY Speed : INT
    GET
      Speed := spd;
    END_GET
  END_PROPERTY
END_FUNCTION_BLOCK`)).toMatch(/Unsupported PROPERTY declaration.*PROPERTY_GET or PROPERTY_SET/)
    expect(refusal(`INTERFACE IDrive
  PROPERTY Pos : INT
  END_PROPERTY
END_INTERFACE`)).toMatch(/Unsupported PROPERTY declaration/)
    expect(refusal('VAR x : INT; END_VAR\nPROPERTY Speed : INT\nEND_PROPERTY')).toMatch(/Unsupported PROPERTY declaration/)
    // the word is not reserved: a variable may still be called Property
    expect(refusal('VAR Property : INT; END_VAR\nProperty := 1;')).toBe('(accepted)')
  })

  it('VAR_INST, in a method and in a block', () => {
    expect(refusal(`FUNCTION_BLOCK M
  METHOD Count : INT
    VAR_INST total : INT; END_VAR
    total := total + 1;
    Count := total;
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/VAR_INST is not part of IEC 61131-3; declare the variable in the FUNCTION_BLOCK's VAR instead/)
    expect(refusal(`FUNCTION_BLOCK M
  VAR_INST n : INT; END_VAR
END_FUNCTION_BLOCK`)).toMatch(/VAR_INST is not part of IEC 61131-3/)
  })

  it('REFERENCE TO, REF= and __ISVALIDREF, a non-IEC reference', () => {
    expect(refusal('VAR r : REFERENCE TO INT; END_VAR')).toMatch(/REFERENCE TO is not IEC 61131-3; declare REF_TO and dereference with \^/)
    expect(refusal('FUNCTION_BLOCK F\n  VAR_INPUT r : REFERENCE TO INT; END_VAR\nEND_FUNCTION_BLOCK')).toMatch(/REFERENCE TO is not IEC 61131-3/)
    expect(refusal('VAR r : REF_TO INT; a : INT; END_VAR\nr REF= a;')).toMatch(/REF= is not IEC 61131-3; declare the variable REF_TO and give it a reference with REF\(\): r := REF\(place\);/)
    expect(refusal('VAR r : REF_TO INT; ok : BOOL; END_VAR\nok := __ISVALIDREF(r);')).toMatch(/__ISVALIDREF is not IEC 61131-3; declare the reference REF_TO and compare it with NULL/)
  })

  it("THIS^, which IEC writes THIS (SUPER^ keeps its ^)", () => {
    expect(refusal(`FUNCTION_BLOCK M
  VAR n : INT; END_VAR
  METHOD Get : INT
    Get := THIS^.n;
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/THIS\^ is not how IEC 61131-3 writes it: THIS is used as it is, THIS.x/)
    expect(refusal(`FUNCTION_BLOCK B
  METHOD Get : INT
    Get := 1;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B
  METHOD Get : INT
    Get := SUPER.Get();
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/write SUPER\^/)
  })
})

describe('EXTENDS', () => {
  const base = `FUNCTION_BLOCK Counter
  VAR_INPUT en : BOOL; END_VAR
  VAR_OUTPUT cnt : INT; END_VAR
  VAR step : INT := 1; END_VAR
  METHOD Gain : INT
    Gain := 1;
  END_METHOD
  METHOD Run : INT
    cnt := cnt + Gain() * step;
    Run := cnt;
  END_METHOD
  IF en THEN cnt := cnt + step; END_IF;
END_FUNCTION_BLOCK
`
  it("inherits its base's variables, inputs and outputs, and runs its own body, not the base's", () => {
    run(
      `${base}FUNCTION_BLOCK Twice EXTENDS Counter
  VAR_OUTPUT doubled : INT; END_VAR
  doubled := cnt * 2;
END_FUNCTION_BLOCK
VAR c : Twice; r : INT; d : INT; END_VAR
c(en := TRUE, cnt => r, doubled => d);`,
      3,
      { r: 0, d: 0 },
    )
  })

  it("SUPER^() runs the base class's body on this instance, SUPER^.M() its method", () => {
    run(
      `${base}FUNCTION_BLOCK Twice EXTENDS Counter
  VAR_OUTPUT doubled : INT; END_VAR
  METHOD Gain : INT
    Gain := SUPER^.Gain() + 9;
  END_METHOD
  SUPER^();
  doubled := cnt * 2;
END_FUNCTION_BLOCK
VAR c : Twice; r : INT; d : INT; g : INT; END_VAR
c(en := TRUE, cnt => r, doubled => d);
g := c.Gain();`,
      3,
      { r: 3, d: 6, g: 10 },
    )
  })

  it("dispatches on the instance's class: a base method calling an overridden one runs the override", () => {
    run(
      `${base}FUNCTION_BLOCK Fast EXTENDS Counter
  METHOD Gain : INT
    Gain := 5;
  END_METHOD
END_FUNCTION_BLOCK
VAR slow : Counter; fast : Fast; a : INT; b : INT; END_VAR
a := slow.Run();
b := fast.Run();`,
      2,
      { a: 2, b: 10 },
    )
  })

  it('takes an ABSTRACT base whose derived blocks implement what it leaves open, and FINAL and OVERRIDE as written', () => {
    run(
      `FUNCTION_BLOCK ABSTRACT Shape
  METHOD ABSTRACT Area : REAL
  END_METHOD
  METHOD Twice : REAL
    Twice := 2.0 * Area();
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK FINAL Square EXTENDS Shape
  VAR_INPUT side : REAL; END_VAR
  METHOD OVERRIDE Area : REAL
    Area := side * side;
  END_METHOD
END_FUNCTION_BLOCK
VAR sq : Square; a : REAL; END_VAR
sq(side := 3.0);
a := sq.Twice();`,
      1,
      { a: 18 },
    )
  })

  it('refuses what IEC refuses of a derivation', () => {
    expect(refusal(`FUNCTION_BLOCK FINAL B END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B END_FUNCTION_BLOCK`)).toMatch(/'B' is FINAL/)
    expect(refusal(`FUNCTION_BLOCK B VAR x : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B VAR x : INT; END_VAR END_FUNCTION_BLOCK`)).toMatch(/'x' is already a variable of 'B'/)
    expect(refusal(`FUNCTION_BLOCK B
  METHOD M : INT
    VAR_INPUT a : INT; END_VAR
    M := a;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B
  METHOD M : INT
    VAR_INPUT a : DINT; END_VAR
    M := 1;
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/takes and returns exactly what that one does/)
    expect(refusal(`FUNCTION_BLOCK B END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B
  METHOD OVERRIDE M
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/inherits no method of that name to override/)
    expect(refusal(`FUNCTION_BLOCK ABSTRACT B
  METHOD ABSTRACT M
  END_METHOD
END_FUNCTION_BLOCK
VAR b : B; END_VAR`)).toMatch(/'B' is ABSTRACT, so nothing is an instance of it/)
    expect(refusal(`FUNCTION_BLOCK ABSTRACT B
  METHOD ABSTRACT M
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B END_FUNCTION_BLOCK`)).toMatch(/'D' is not ABSTRACT, so it implements method 'M'/)
    expect(refusal(`FUNCTION_BLOCK A EXTENDS B END_FUNCTION_BLOCK
FUNCTION_BLOCK B EXTENDS A END_FUNCTION_BLOCK`)).toMatch(/derives from itself/)
    expect(refusal(`FUNCTION_BLOCK B
  METHOD PROTECTED Inner : INT
    Inner := 1;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B
  METHOD Outer : INT
    Outer := Inner();
  END_METHOD
END_FUNCTION_BLOCK
VAR d : D; x : INT; END_VAR
x := d.Outer();
x := d.Inner();`)).toMatch(/PROTECTED/)
  })
})

describe('INTERFACE', () => {
  const decls = `INTERFACE IDrive
  METHOD Travel : INT
    VAR_INPUT dist : INT; END_VAR
  END_METHOD
  METHOD Pos : INT
  END_METHOD
  METHOD Place
    VAR_INPUT v : INT; END_VAR
  END_METHOD
END_INTERFACE
FUNCTION_BLOCK Belt IMPLEMENTS IDrive
  VAR p : INT; END_VAR
  METHOD Travel : INT
    VAR_INPUT dist : INT; END_VAR
    p := p + dist;
    Travel := p;
  END_METHOD
  METHOD Pos : INT
    Pos := p;
  END_METHOD
  METHOD Place
    VAR_INPUT v : INT; END_VAR
    p := v;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Lift IMPLEMENTS IDrive
  VAR h : INT; END_VAR
  METHOD Travel : INT
    VAR_INPUT dist : INT; END_VAR
    h := h + 10 * dist;
    Travel := h;
  END_METHOD
  METHOD Pos : INT
    Pos := h;
  END_METHOD
  METHOD Place
    VAR_INPUT v : INT; END_VAR
    h := v;
  END_METHOD
END_FUNCTION_BLOCK
`
  it("calls the implementation of the instance it refers to, and says whether it refers to one (compared with NULL, or 0)", () => {
    run(
      `${decls}VAR belt : Belt; lift : Lift; d : IDrive; a : INT; b : INT; c : INT; none : BOOL; some : BOOL; END_VAR
none := d = NULL;
d := belt;
a := d.Travel(dist := 2);
d := lift;
b := d.Travel(3);
d.Place(v := 7);
c := d.Pos() + belt.Pos();
some := d <> 0;`,
      1,
      { a: 2, b: 30, c: 9, none: true, some: true },
    )
  })

  it('is passed to a block as an input, and pointed at THIS, at another interface and at nothing', () => {
    run(
      `${decls}FUNCTION_BLOCK Mover
  VAR_INPUT drive : IDrive; END_VAR
  VAR_OUTPUT at : INT; END_VAR
  IF drive <> 0 THEN at := drive.Travel(dist := 1); END_IF;
END_FUNCTION_BLOCK
FUNCTION_BLOCK Self IMPLEMENTS IDrive
  VAR me : IDrive; n : INT; END_VAR
  METHOD Travel : INT
    VAR_INPUT dist : INT; END_VAR
    n := n + dist;
    Travel := n;
  END_METHOD
  METHOD Pos : INT
    Pos := n;
  END_METHOD
  METHOD Place
    VAR_INPUT v : INT; END_VAR
    n := v;
  END_METHOD
  METHOD Again : INT
    me := THIS;
    Again := me.Travel(dist := 100);
  END_METHOD
END_FUNCTION_BLOCK
VAR belt : Belt; lift : Lift; s : Self; mv : Mover; d : IDrive; e : IDrive; x : INT; y : INT; z : INT; END_VAR
d := lift;
e := d;
mv(drive := e, at => x);
mv(drive := belt, at => y);
z := s.Again();
d := NULL;
mv(drive := d);`,
      2,
      { x: 20, y: 2, z: 200 },
    )
  })

  it('faults a call through one that refers to no instance', () => {
    faults(`${decls}VAR d : IDrive; x : INT; END_VAR
x := d.Travel(dist := 1);`, /through an interface that refers to no instance/)
  })

  it('extends interfaces, and a derived block implements what its base declares', () => {
    run(
      `INTERFACE IA
  METHOD A : INT
  END_METHOD
END_INTERFACE
INTERFACE IB EXTENDS IA
  METHOD B : INT
  END_METHOD
END_INTERFACE
FUNCTION_BLOCK Base IMPLEMENTS IB
  METHOD A : INT
    A := 1;
  END_METHOD
  METHOD B : INT
    B := 2;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Derived EXTENDS Base
  METHOD B : INT
    B := 20;
  END_METHOD
END_FUNCTION_BLOCK
VAR d : Derived; ia : IA; ib : IB; x : INT; END_VAR
ib := d;
ia := ib;
x := ia.A() + ib.B();`,
      1,
      { x: 21 },
    )
  })

  it('refuses what an interface cannot be given or asked', () => {
    expect(refusal(`${decls}FUNCTION_BLOCK Other END_FUNCTION_BLOCK
VAR o : Other; d : IDrive; END_VAR
d := o;`)).toMatch(/'o' is a Other, which does not implement IDrive/)
    expect(refusal(`INTERFACE I
  METHOD M : INT
  END_METHOD
END_INTERFACE
FUNCTION_BLOCK F IMPLEMENTS I END_FUNCTION_BLOCK`)).toMatch(/IMPLEMENTS I, and has no method 'M'/)
    expect(refusal(`${decls}VAR d : IDrive; x : INT; END_VAR
x := d;`)).toMatch(/is an interface: call its methods/)
    expect(refusal(`${decls}VAR d : ARRAY [1..2] OF IDrive; e : ARRAY [1..3] OF IDrive; END_VAR
d := e;`)).toMatch(/array/i)
    expect(refusal(`${decls}FUNCTION_BLOCK Fleet
  VAR_INPUT all : ARRAY [1..2] OF IDrive; END_VAR
END_FUNCTION_BLOCK
VAR f : Fleet; drives : ARRAY [1..3] OF IDrive; END_VAR f(all := drives);`)).toMatch(/array/i)
  })
})

describe('FUNCTION-local REF_TO', () => {
  it('resets references on every call and aliases only the passed copy of the input', () => {
    run(`FUNCTION Increment : INT
VAR_INPUT n : INT; END_VAR
VAR r : REF_TO INT; END_VAR
VAR_TEMP s : REF_TO INT; END_VAR
IF r = NULL AND s = NULL THEN
  r := REF(n);
  s := r;
  s^ := s^ + 1;
  Increment := r^;
END_IF;
END_FUNCTION
VAR a : INT := 3; x, y : INT; END_VAR
x := Increment(a);
y := Increment(x);`, 3, { a: 3, x: 4, y: 5 })
  })

  it('allows references to a local array element and function result', () => {
    run(`FUNCTION Pick : INT
VAR values : ARRAY[1..3] OF INT := [2,4,6]; r, s : REF_TO INT; END_VAR
r := REF(values[2]);
s := REF(Pick);
s^ := r^ * 2;
END_FUNCTION
VAR result : INT; END_VAR result := Pick();`, 2, { result: 8 })
  })

  it('refuses to retain locals as globals, as aliases or via method and block inputs', () => {
    const store = `CLASS Keeper
VAR keep : REF_TO INT; END_VAR
METHOD Remember VAR_INPUT p : REF_TO INT; END_VAR keep := p; END_METHOD
END_CLASS
FUNCTION_BLOCK BlockStore VAR_INPUT keep : REF_TO INT; END_VAR END_FUNCTION_BLOCK
VAR_GLOBAL saved : REF_TO INT; k : Keeper; b : BlockStore; END_VAR
FUNCTION Bad : INT
VAR value : INT; r : REF_TO INT; END_VAR
r := REF(value);
`
    for (const statement of ['saved := REF(value);', 'saved := r;', 'saved := REF(r^);', 'b(keep := r);', 'k.Remember(REF(value));', 'k.Remember(r);']) {
      expect(refusal(`${store}${statement} END_FUNCTION`), statement).toMatch(/temporary/)
    }
    expect(refusal('FUNCTION Bad : REF_TO INT VAR n : INT; END_VAR Bad := REF(n); END_FUNCTION')).toMatch(/temporary/)
    expect(refusal('FUNCTION Bad : INT VAR_INPUT r : REF_TO INT; END_VAR VAR n : INT; END_VAR r := REF(n); END_FUNCTION')).toMatch(/temporary/)
    expect(refusal('FUNCTION Bad : INT VAR_OUTPUT r : REF_TO INT; END_VAR VAR n : INT; END_VAR r := REF(n); END_FUNCTION')).toMatch(/temporary/)
  })
})

describe('REF_TO', () => {
  it('reads and writes, through ^, the place REF() gives it, is given another reference and NULL, and is compared with NULL', () => {
    run(
      `TYPE Pkg : STRUCT id : INT; name : STRING[10]; END_STRUCT; END_TYPE
VAR a : INT := 5; b : INT := 50; arr : ARRAY [1..3] OF Pkg; i : INT := 2;
  r : REF_TO INT; r2 : REF_TO INT; p : REF_TO Pkg; s : REF_TO STRING[10];
  before : BOOL; after : BOOL; gone : BOOL; x : INT; y : INT; n : STRING[10]; END_VAR
before := r <> NULL;
r := REF(a);
after := NULL <> r;
r^ := r^ + 1;
x := r^;
r := REF(b);
r2 := r;
r2^ := r2^ * 2;
p := REF(arr[i]);
p^.id := 9;
p^.name := 'box';
s := REF(arr[2].name);
n := s^;
y := arr[2].id;
r2 := NULL;
gone := r2 = NULL;`,
      1,
      { before: false, after: true, a: 6, x: 6, b: 100, y: 9, n: 'box', gone: true },
    )
  })

  it("is given by a call to a block's REF_TO input (REF(), another REF_TO or NULL), and refers to an instance a method then runs on, by its own class", () => {
    run(
      `FUNCTION_BLOCK Base
  METHOD Gain : INT
    Gain := 1;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Child EXTENDS Base
  METHOD Gain : INT
    Gain := 3;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Inc
  VAR_INPUT target : REF_TO INT; END_VAR
  IF target <> NULL THEN target^ := target^ + 1; END_IF;
END_FUNCTION_BLOCK
VAR c : Child; b : Base; p : REF_TO Base; k : INT; rk : REF_TO INT; inc : Inc; g1 : INT; g2 : INT; END_VAR
p := REF(c);
g1 := p^.Gain();
p := REF(b);
g2 := p^.Gain();
rk := REF(k);
inc(target := REF(k));
inc();
inc(target := rk);
inc(target := NULL);
inc();`,
      2,
      { g1: 3, g2: 1, k: 6 },
    )
  })

  it("is a method's input, kept by its block, and REF(r^) is what r refers to", () => {
    run(
      `FUNCTION_BLOCK Acc
  VAR keep : REF_TO INT; END_VAR
  METHOD Hold
    VAR_INPUT r : REF_TO INT; END_VAR
    keep := r;
  END_METHOD
  METHOD Put : INT
    VAR_INPUT v : INT; END_VAR
    IF keep <> NULL THEN
      keep^ := keep^ + v;
      Put := keep^;
    END_IF;
  END_METHOD
END_FUNCTION_BLOCK
VAR acc : Acc; total : INT; r : REF_TO INT; r2 : REF_TO INT; out1 : INT; out2 : INT; END_VAR
r := REF(total);
r2 := REF(r^);
acc.Hold(r := r2);
out1 := acc.Put(v := 5);
out2 := acc.Put(2);`,
      2,
      { total: 14, out1: 12, out2: 14 },
    )
  })

  it('faults on a write through NULL or a read after assigning a NULL reference', () => {
    faults('VAR r : REF_TO INT; END_VAR\nr^ := 1;', /a REF_TO that is NULL was dereferenced/)
    faults('VAR r : REF_TO INT; r2 : REF_TO INT; a : INT; END_VAR\nr := REF(a);\nr := r2;\na := r^;', /a REF_TO that is NULL was dereferenced/)
  })

  it('refuses what a reference cannot refer to or be', () => {
    expect(refusal('VAR CONSTANT c : INT := 1; END_VAR\nVAR r : REF_TO INT; END_VAR\nr := REF(c);')).toMatch(/cannot refer to CONSTANT 'c'/)
    expect(refusal('VAR r : REF_TO INT; a : INT; END_VAR\nr := REF(a + 1);')).toMatch(/REF\(\) takes a place/)
    expect(refusal('VAR r : REF_TO INT; a : DINT; END_VAR\nr := REF(a);')).toMatch(/refers to INT, and 'a' is DINT/)
    expect(refusal('VAR r : REF_TO INT; r2 : REF_TO DINT; END_VAR\nr := r2;')).toMatch(/refers to INT, and 'r2' is REF_TO DINT/)
    expect(refusal('VAR r : REF_TO INT := 3; END_VAR')).toMatch(/has no initial value \(it starts NULL\)/)
    expect(refusal('VAR r : REF_TO INT; END_VAR\nr := 0;')).toMatch(/give it NULL for no reference, not 0/)
    expect(refusal('VAR r : REF_TO INT; a : INT; END_VAR\na := r;')).toMatch(/'r' is a REF_TO: dereference it to read what it refers to \(r\^\)/)
    expect(refusal('VAR a : INT; END_VAR\na := REF(a);')).toMatch(/REF\(x\) is a reference to x/)
    expect(refusal('VAR a : INT; END_VAR\na^ := 1;')).toMatch(/'a' is INT, not a REF_TO, so \^ cannot dereference it/)
    expect(refusal('VAR r : REF_TO INT; ok : BOOL; END_VAR\nok := r = 0;')).toMatch(/compare it with NULL, not 0/)
    expect(refusal('VAR r : REF_TO INT; r2 : REF_TO DINT; ok : BOOL; END_VAR\nok := r = r2;')).toMatch(/matching REF_TO types/)
    expect(refusal('VAR a : INT; ok : BOOL; END_VAR\nok := a = NULL;')).toMatch(/NULL is compared only with a REF_TO/)
    expect(refusal('VAR a : INT; END_VAR\na := NULL;')).toMatch(/NULL is the reference to nothing/)
    expect(refusal('TYPE P : STRUCT id : INT; END_STRUCT; END_TYPE\nVAR r : REF_TO P; n : INT; END_VAR\nn := r.id;')).toMatch(/'r' is a REF_TO: dereference it to reach what it refers to, r\^.id/)
    expect(refusal(`FUNCTION_BLOCK F
  VAR keep : REF_TO INT; END_VAR
  METHOD Grab
    VAR t : INT; END_VAR
    keep := REF(t);
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/temporary of the method running/)
    expect(refusal('VAR p : POINTER TO INT; END_VAR')).toMatch(/POINTER TO is not IEC 61131-3/)
  })
})

describe('references and interfaces in structures', () => {
  const links = `TYPE Link : STRUCT
  next : REF_TO Link;
  count : REF_TO INT;
  value : INT;
END_STRUCT;
Pair : STRUCT items : ARRAY [1..2] OF Link; END_STRUCT;
END_TYPE
VAR a, b : Pair; n, x, y : INT; same : BOOL; END_VAR
a.items[1].next := REF(a.items[2]);
a.items[2].next := REF(a.items[1]);
a.items[1].count := REF(n);
a.items[2].value := 10;
b := a;
b.items[1].next^.value := b.items[1].next^.value + 1;
b.items[1].next^.next^.count^ := b.items[1].count^ + 5;
same := b.items[1].count = a.items[1].count;
x := a.items[2].value;
y := b.items[2].value;`
  const feed = `INTERFACE IFeed
  METHOD StepValue : DINT END_METHOD
END_INTERFACE
CLASS Feed IMPLEMENTS IFeed
  VAR counter : DINT; END_VAR
  METHOD PUBLIC StepValue : DINT counter := counter + 1; StepValue := counter; END_METHOD
END_CLASS
CLASS Fast EXTENDS Feed
  METHOD PUBLIC OVERRIDE StepValue : DINT StepValue := SUPER^.StepValue() + 20; END_METHOD
END_CLASS
TYPE Cell : STRUCT source : IFeed; direct : REF_TO Feed; other : ARRAY [1..2] OF IFeed; END_STRUCT; END_TYPE`

  it('copies links without traversing the referenced records or changing their addresses', () => {
    run(links, 2, { n: 10, x: 11, y: 10, same: true })
    const xml = exportProgram(links, 'plcopen-xml').content
    expect(xml).toContain('<pointer><baseType><derived name="Link"/></baseType></pointer>')
    run(importPlcopenXml(xml).source, 2, { n: 10, x: 11, y: 10, same: true })
  })

  it('keeps dispatch through a copied interface field, array element and reference to a base class', () => {
    const source = `${feed}
VAR f : Fast; a, b : Cell; x, y, z : DINT; ok : BOOL; END_VAR
a.source := f;
a.direct := REF(f);
a.other[2] := a.source;
b := a;
a.source := NULL;
ok := (a.source = NULL) AND (b.source <> NULL);
x := b.source.StepValue();
y := b.direct^.StepValue();
z := b.other[2].StepValue();`
    const want = { x: 24, y: 25, z: 26, ok: true }
    run(source, 2, want)
    run(importPlcopenXml(exportProgram(source, 'plcopen-xml').content).source, 2, want)
  })

  it('passes a structure by value and returns it with references to long-lived storage', () => {
    run(`TYPE Links : STRUCT r : REF_TO INT; labels : ARRAY [0..1] OF REF_TO STRING[6]; END_STRUCT; END_TYPE
FUNCTION Edit : Links
  VAR_INPUT fromCell : Links; END_VAR
  fromCell.r^ := fromCell.r^ + 1;
  Edit := fromCell;
  Edit.labels[1] := fromCell.labels[0];
  fromCell.r := NULL;
END_FUNCTION
VAR a,b : Links; i : INT; label : STRING[6]; same : BOOL; END_VAR
a.r := REF(i); a.labels[0] := REF(label);
b := Edit(a); b.labels[1]^ := 'abcdefgh';
same := (a.labels[1] = NULL) AND (a.r = b.r);`, 2, { i: 2, label: 'abcdef', same: true })
  })

  it('keeps addresses out of input, force and watch tables and clears them on warm restart', () => {
    const source = `${feed}
VAR RETAIN state : Cell; n : INT; END_VAR VAR f : Feed; empty : BOOL; END_VAR
empty := (state.direct = NULL) AND (state.source = NULL) AND (state.other[1] = NULL);
state.direct := REF(f); state.source := f; state.other[1] := f; n := n + 1;`
    const p = compile(source)
    for (const k of ['state.direct', 'state.source', 'state.other[1]']) {
      expect(p.varInfo(k)).toBeUndefined()
      expect(k in p.watch).toBe(false)
      p.setInput(k, 32)
    }
    p.scan(0.1)
    expect(p.get('empty')).toBe(true)
    p.scan(0.1)
    expect(p.get('empty')).toBe(false)
    p.restart!('warm')
    p.scan(0.1)
    expect(p.get('empty')).toBe(true)
    expect(p.get('n')).toBe(3)
  })

  it('faults on unbound fields and rejects mismatches, constants and output writes', () => {
    faults(`${feed} VAR c : Cell; x : DINT; END_VAR x := c.source.StepValue();`, /refers to no instance/)
    faults(`${feed} VAR c : Cell; x : DINT; END_VAR x := c.direct^.StepValue();`, /NULL/)
    expect(refusal(`${feed} VAR c : Cell; n : INT; END_VAR c.direct := REF(n);`)).toMatch(/exactly/)
    expect(refusal('TYPE Link : STRUCT p : REF_TO INT := 3; END_STRUCT; END_TYPE')).toMatch(/starts NULL/)
    const decl = 'TYPE Link : STRUCT p : REF_TO INT; n : INT; END_STRUCT; END_TYPE'
    expect(refusal(`${decl} VAR CONSTANT c : Link := (n := 1); END_VAR c.p := NULL;`)).toMatch(/CONSTANT/)
    expect(refusal(`${decl} FUNCTION_BLOCK F VAR_OUTPUT c : Link; END_VAR END_FUNCTION_BLOCK VAR b : F; END_VAR b.c.p := NULL;`)).toMatch(/function-block output/)
  })

  it('prevents a temporary from escaping through a copy, a nested reference field or a method input', () => {
    const decl = `TYPE Link : STRUCT p : REF_TO INT; refs : ARRAY [1..2] OF REF_TO INT; END_STRUCT; END_TYPE
CLASS Keeper
VAR state : Link; END_VAR
METHOD Keep VAR_INPUT ptr : REF_TO INT; END_VAR state.p := ptr; END_METHOD
METHOD Bad
VAR n : INT; local : Link; r : REF_TO INT; END_VAR
r := REF(n);`
    for (const write of ['state.p := REF(n);', 'state.p := r;', 'state.p := REF(r^);', 'local.p := REF(n); state := local;', 'local.refs[1] := REF(n);', 'Keep(REF(n));', 'Keep(r);']) {
      expect(refusal(`${decl} ${write} END_METHOD END_CLASS`), write).toMatch(/temporary/)
    }
  })
})

describe('method results referring to existing storage', () => {
  it('returns another interface, calls through it and uses the reference result in an expression', () => {
    const source = `INTERFACE IFeed
  METHOD Item : REF_TO INT END_METHOD
  METHOD Current : INT END_METHOD
END_INTERFACE
CLASS Feed IMPLEMENTS IFeed
  VAR PRIVATE val : INT; END_VAR
  METHOD PUBLIC Item : REF_TO INT Item := REF(THIS.val); END_METHOD
  METHOD PUBLIC Current : INT Current := val; END_METHOD
  METHOD PUBLIC Self : IFeed Self := THIS; END_METHOD
  METHOD PUBLIC Copy : REF_TO INT Copy := Item(); END_METHOD
END_CLASS
TYPE Cell : STRUCT handle : IFeed; value : REF_TO INT; END_STRUCT; END_TYPE
VAR a : Feed; state : Cell; p : REF_TO INT; x, y : INT; ok, same : BOOL; END_VAR
state.handle := a.Self();
state.value := state.handle.Item();
state.value^ := state.value^ + 4;
p := a.Copy();
x := p^;
y := state.handle.Current();
ok := (a.Copy() <> NULL) AND (a.Self() <> NULL);
same := p = a.Item();`
    const want = { x: 8, y: 8, ok: true, same: true }
    run(source, 2, want)
    run(importPlcopenXml(exportProgram(source, 'plcopen-xml').content).source, 2, want)
  })

  it('compares REF(THIS) to a caller’s reference and links instances of the same class', () => {
    run(`CLASS Link
  VAR peer : REF_TO Link; count : DINT; END_VAR
  METHOD PUBLIC Connect VAR_INPUT source : REF_TO Link; END_VAR THIS.peer := source; END_METHOD
  METHOD PUBLIC NextValue : DINT count := count + 1; NextValue := count; END_METHOD
  METHOD PUBLIC PeerValue : DINT PeerValue := THIS.peer^.NextValue(); END_METHOD
  METHOD PUBLIC Self : REF_TO Link Self := REF(THIS); END_METHOD
END_CLASS
VAR a, b : Link; p : REF_TO Link; x, y : DINT; same : BOOL; END_VAR
p := REF(b); same := b.Self() = p;
a.Connect(b.Self()); x := a.PeerValue(); y := b.NextValue();`, 2, { x: 3, y: 4, same: true })
  })

  it('rejects escaping temporary and input copies, including nested aliases', () => {
    const header = `TYPE RecordType : STRUCT val : INT; END_STRUCT; END_TYPE
FUNCTION_BLOCK Store VAR_TEMP temp : RecordType; END_VAR
METHOD Borrow : REF_TO INT
VAR_INPUT number : INT; END_VAR VAR_IN_OUT byRef : INT; END_VAR
VAR n : INT; r : REF_TO INT; END_VAR
r := REF(n);`
    for (const value of ['REF(n)', 'REF(temp.val)', 'REF(THIS.temp.val)', 'REF(number)', 'REF(byRef)', 'r', 'REF(r^)']) {
      expect(refusal(`${header} Borrow := ${value}; END_METHOD END_FUNCTION_BLOCK`), value).toMatch(/temporary/)
    }
  })

  it('rejects incompatible method results and faults on dereferencing a returned NULL', () => {
    const box = `CLASS Box
VAR n : INT; END_VAR
METHOD Addr : REF_TO INT Addr := REF(THIS.n); END_METHOD
METHOD Missing : REF_TO INT Missing := NULL; END_METHOD
END_CLASS`
    expect(() => compile(`${box} VAR a : Box; p : REF_TO BOOL; END_VAR p := a.Addr();`)).toThrow(/exactly|refers/)
    const p = compile(`${box} VAR a : Box; p : REF_TO INT; END_VAR p := a.Missing(); p^ := 4;`)
    expect(() => p.scan(0.01)).toThrow(/NULL/)
  })
})

describe('function results referring to existing storage', () => {
  function check(source: string, expected: Record<string, number | boolean>) {
    const xml = exportProgram(source, 'plcopen-xml').content
    for (const src of [source, importPlcopenXml(xml).source, exportProgram(source, 'iec-text').content]) {
      const p = compile(src)
      const aliases = aliasesOfProgram(p)
      p.scan(0.01)
      for (const [name, want] of Object.entries(expected)) expect(p.get(aliases.get(name) ?? name), name).toBe(want)
    }
  }

  it('passes, compares and returns caller references through nested function calls', () => {
    check(`FUNCTION SelectItem : REF_TO INT
VAR_INPUT leftItem, rightItem : REF_TO INT; useLeft : BOOL; END_VAR
IF useLeft THEN SelectItem := leftItem; ELSE SelectItem := rightItem; END_IF;
END_FUNCTION
FUNCTION Increment : INT
VAR_INPUT item : REF_TO INT; END_VAR
IF item <> NULL THEN item^ := item^ + 1; Increment := item^; END_IF;
END_FUNCTION
VAR a : INT := 2; b : INT := 8; p, q : REF_TO INT; first, second : INT; same, empty : BOOL; END_VAR
p := REF(a);
q := SelectItem(rightItem := REF(b), useLeft := FALSE, leftItem := p);
first := Increment(q);
second := Increment(SelectItem(p, q, TRUE));
same := p = SelectItem(p, q, TRUE);
empty := SelectItem(NULL, q, TRUE) = NULL;`, { a: 3, b: 9, first: 9, second: 3, same: true, empty: true })
  })

  it('passes a returned interface to another function and invokes the right instance', () => {
    check(`INTERFACE IScale METHOD Weight : INT END_METHOD END_INTERFACE
CLASS Scale IMPLEMENTS IScale
  METHOD Weight : INT Weight := 53; END_METHOD
END_CLASS
FUNCTION GetScale : IScale
VAR_INPUT source : IScale; END_VAR
GetScale := source;
END_FUNCTION
FUNCTION Weigh : INT
VAR_INPUT station : IScale; END_VAR
IF station <> NULL THEN Weigh := station.Weight(); END_IF;
END_FUNCTION
VAR s : Scale; chosen : IScale; a, b : INT; empty : BOOL; END_VAR
chosen := GetScale(s);
a := Weigh(chosen); b := Weigh(GetScale(s)); empty := GetScale(NULL) = NULL;`, { a: 53, b: 53, empty: true })
  })

  it('clears the previous reference result before the next call', () => {
    check(`FUNCTION Maybe : REF_TO INT
    VAR_INPUT take : BOOL; src : REF_TO INT; END_VAR
    IF take THEN Maybe := src; END_IF;
    END_FUNCTION
    VAR n : INT; p : REF_TO INT; cleared : BOOL; END_VAR
    p := Maybe(TRUE, REF(n)); p^ := 10; cleared := Maybe(FALSE, p) = NULL;`, { n: 10, cleared: true })
  })

  it.each([
    'VAR n : INT; END_VAR Bad := REF(n);',
    'VAR_INPUT n : INT; END_VAR Bad := REF(n);',
    'VAR n : INT; p : REF_TO INT; END_VAR p := REF(n); Bad := p;',
    'VAR n : INT; END_VAR Bad := Pass(REF(n));',
    'VAR n : INT; p : REF_TO INT; END_VAR p := REF(n); Bad := Pass(p);',
    'VAR_IN_OUT n : INT; END_VAR Bad := REF(n);',
  ])('rejects a function result that outlives a temporary %#', body => {
    expect(() => compile(`FUNCTION Pass : REF_TO INT VAR_INPUT r : REF_TO INT; END_VAR Pass := r; END_FUNCTION
    FUNCTION Bad : REF_TO INT ${body} END_FUNCTION`)).toThrow(/temporary|local|outlive/)
  })

  it('rejects wrong referent types and a reference to a constant on a function call', () => {
    const src = `FUNCTION ReadIt : INT VAR_INPUT r : REF_TO INT; END_VAR ReadIt := r^; END_FUNCTION
    VAR n : INT; END_VAR VAR CONSTANT fixed : INT := 2; END_VAR VAR b : BOOL; END_VAR`
    expect(() => compile(src + ' n := ReadIt(REF(b));')).toThrow(/exactly/)
    expect(() => compile(src + ' n := ReadIt(REF(fixed));')).toThrow(/CONSTANT/)
    const p = compile(src + ' n := ReadIt(NULL);')
    expect(() => p.scan(0.01)).toThrow(/NULL/)
  })
})

describe('nested REF_TO', () => {
  it('writes a new binding through one level and a value through two or three', () => {
    const source = `VAR a, b, x, y, z : INT; p, q : REF_TO INT; pp : REF_TO REF_TO INT;
  ppp : REF_TO REF_TO REF_TO INT; ok, same : BOOL; END_VAR
p := REF(a); q := REF(b); pp := REF(p); ppp := REF(pp);
ppp^^^ := 7; x := a;
ppp^^ := q; pp^^ := 10; y := b;
same := (p = q) AND (ppp^^ = q);
pp^ := NULL; ok := (pp^ = NULL) AND (pp <> NULL);
ppp^ := REF(q); ppp^^^ := 22; z := b;`
    const want = { x: 7, y: 10, z: 22, same: true, ok: true }
    run(source, 2, want)
    run(importPlcopenXml(exportProgram(source, 'plcopen-xml').content).source, 2, want)
  })

  it('retains string capacity, structure types and bounds when dereferencing fields and indexed slots', () => {
    run(`TYPE Data : STRUCT count : INT; END_STRUCT;
Cell : STRUCT inner : REF_TO Data; head : REF_TO REF_TO Data; labels : ARRAY[1..2] OF REF_TO REF_TO STRING[4]; END_STRUCT; END_TYPE
VAR d : Data; c : Cell; p : REF_TO STRING[4]; label : STRING[4]; x : INT;
  refs : ARRAY[1..2] OF REF_TO INT; base : REF_TO ARRAY[1..2] OF REF_TO INT; END_VAR
c.head := REF(c.inner); c.head^ := REF(d); c.head^^.count := c.head^^.count + 2;
c.labels[2] := REF(p); c.labels[2]^ := REF(label); c.labels[2]^^ := 'abcdefgh';
base := REF(refs); base^[2] := REF(x); base^[2]^ := d.count;`, 2, { x: 4, label: 'abcd' })
  })

  it('rebinds an interface slot and dispatches on the instance it holds', () => {
    run(`INTERFACE I METHOD Value : INT END_METHOD END_INTERFACE
CLASS C IMPLEMENTS I METHOD PUBLIC Value : INT Value := 42; END_METHOD END_CLASS
VAR item : C; input : I; p : REF_TO I; x : INT; ok : BOOL; END_VAR
p := REF(input); p^ := item; x := p^.Value(); p^ := NULL; ok := (input = NULL) AND (p^ = NULL);`, 2, { x: 42, ok: true })
  })

  it('faults at the null level, and rejects excess dereferences and incompatible or short-lived bindings', () => {
    const vars = 'VAR p : REF_TO INT; pp : REF_TO REF_TO INT; x : INT; END_VAR'
    faults(`${vars} pp^ := REF(x);`, /NULL/)
    faults(`${vars} pp := REF(p); x := pp^^;`, /NULL/)
    expect(refusal(`${vars} x := pp^^^;`)).toMatch(/cannot dereference/)
    expect(refusal(`${vars} pp := REF(x);`)).toMatch(/exactly/)
    expect(refusal('VAR p : REF_TO STRING[8]; pp : REF_TO REF_TO STRING[6]; END_VAR pp := REF(p);')).toMatch(/exactly/)
    expect(refusal('TYPE Score : INT(0..50); END_TYPE VAR n : Score; p : REF_TO INT; END_VAR p := REF(n);')).toMatch(/bounds/)
    const setup = `VAR_GLOBAL saved : REF_TO INT; savedSlot : REF_TO REF_TO INT; END_VAR
FUNCTION Bad : INT VAR n : INT; p : REF_TO INT; pp : REF_TO REF_TO INT; END_VAR
p := REF(n); pp := REF(p);`
    for (const write of ['savedSlot := REF(p);', 'savedSlot := pp;', 'saved := pp^;', 'saved := REF(pp^^);', 'pp := REF(saved); pp^ := REF(n);', 'pp := REF(saved); pp^ := p;']) {
      expect(refusal(`${setup} ${write} END_FUNCTION`), write).toMatch(/temporary/)
    }
  })
})

describe('reference pins and array results', () => {
  it('restores array bounds and storage after a function forwards a local array to a block', () => {
    run(`FUNCTION_BLOCK Buffer
 VAR_IN_OUT row : ARRAY[*] OF REF_TO INT; END_VAR
 METHOD PUBLIC First : INT First := row[LOWER_BOUND(row, 1)]^; END_METHOD
 row[LOWER_BOUND(row, 1)]^ := row[LOWER_BOUND(row, 1)]^ + 1;
END_FUNCTION_BLOCK
VAR_GLOBAL b : Buffer; END_VAR
FUNCTION Relay : INT
 VAR_IN_OUT row : ARRAY[*] OF REF_TO INT; END_VAR
 b(row := row); Relay := row[LOWER_BOUND(row, 1)]^;
END_FUNCTION
FUNCTION Borrow : INT
 VAR_INPUT src : REF_TO INT; END_VAR
 VAR local : ARRAY [1..2] OF REF_TO INT; END_VAR
 local[1] := src; Borrow := Relay(local);
END_FUNCTION
VAR held : ARRAY [-2..1] OF REF_TO INT; x,y,z,n : INT; END_VAR
x:=4; y:=10; held[-2] := REF(x); b(row := held); n := Borrow(REF(y)); z := b.First();`, 2, { x: 5, y: 11, n: 11, z: 5 })
  })

  it('restores a block binding after a method passes a private structure', () => {
    run(`TYPE Box : STRUCT cell : REF_TO INT; END_STRUCT; END_TYPE
FUNCTION_BLOCK Buffer
 VAR_IN_OUT box : Box; END_VAR
 METHOD PUBLIC First : INT First := box.cell^; END_METHOD
 box.cell^ := box.cell^ + 1;
END_FUNCTION_BLOCK
VAR_GLOBAL b : Buffer; END_VAR
CLASS Holder
 METHOD PUBLIC Borrow : INT
  VAR_INPUT src : REF_TO INT; END_VAR
  VAR local : Box; END_VAR
  local.cell := src; b(box := local); Borrow := local.cell^;
 END_METHOD
END_CLASS
VAR held : Box; h: Holder; x,y,z,n : INT; END_VAR
x:=4; y:=10; held.cell := REF(x); b(box := held); n := h.Borrow(REF(y)); z := b.First();`, 2, { x: 5, y: 11, n: 11, z: 5 })
  })

  it('captures the reference destination before the block changes its index', () => {
    run(`VAR_GLOBAL i: INT; END_VAR
FUNCTION_BLOCK Pick
 VAR_IN_OUT current : REF_TO INT; END_VAR
 VAR_INPUT target : REF_TO INT; END_VAR
 i := i + 1; current := target;
END_FUNCTION_BLOCK
VAR p : ARRAY[1..2] OF REF_TO INT; x,y : INT; b : Pick; END_VAR
i := 1; p[1] := REF(y); p[2] := REF(y); b(current := p[i], target := REF(x)); p[1]^:=7; p[2]^:=9;`, 2, { x: 7, y: 9 })
  })

  it('rebinds a reference pin on a block and reads the previous target through its output', () => {
    run(`FUNCTION_BLOCK Pick
 VAR_IN_OUT current : REF_TO INT; END_VAR
 VAR_INPUT target : REF_TO INT; END_VAR
 VAR_OUTPUT old : REF_TO INT; END_VAR
 old := current; current := target;
END_FUNCTION_BLOCK
VAR p,q : REF_TO INT; x,y,z : INT; b : Pick; ok: BOOL; END_VAR
p:=REF(x); b(current:=p, target:=REF(y), old=>q); q^:=4; p^:=8; z:=b.old^; ok:=q=b.old;`, 2, { x: 4, y: 8, z: 4, ok: true })
  })

  it('changes an interface in a method and returns the original instance on an output', () => {
    run(`INTERFACE I METHOD Value : INT END_METHOD END_INTERFACE
CLASS C IMPLEMENTS I METHOD PUBLIC Value : INT Value := 42; END_METHOD END_CLASS
CLASS Service
 METHOD PUBLIC Apply
 VAR_IN_OUT next : I; END_VAR
 VAR_OUTPUT previous:I; END_VAR
 previous := next; next := NULL;
 END_METHOD
END_CLASS
VAR item:C; current,other:I; b:Service; x:INT; ok:BOOL; END_VAR
current:=item; b.Apply(next:=current, previous=>other); x:=other.Value(); ok := current=NULL;`, 2, { x: 42, ok: true })
  })

  it('associates named FUNCTION outputs with writable destinations and preserves them in XML', () => {
    const source = `FUNCTION SelectRef : BOOL
 VAR_IN_OUT current : REF_TO INT; END_VAR
 VAR_INPUT target : REF_TO INT; END_VAR
 VAR_OUTPUT old : REF_TO INT; result : INT; END_VAR
 old := current; current := target; result := old^;
 SelectRef := current <> NULL;
END_FUNCTION
VAR p,q : REF_TO INT; x,y,z : INT; ok: BOOL; END_VAR
x:=4; p:=REF(x); ok:=SelectRef(current:=p, target:=REF(y), old=>q, result=>z); q^:=12; p^:=8;`
    const want = { x: 12, y: 8, z: 4, ok: true }
    run(source, 2, want)
    run(importPlcopenXml(exportProgram(source, 'plcopen-xml').content).source, 2, want)
  })

  it('permits an unconnected output alongside an ordinary function result', () => {
    run(`FUNCTION Twice : INT
 VAR_INPUT x:INT; END_VAR
 VAR_OUTPUT shifted:INT; END_VAR
 shifted:=x+1; Twice:=x*2;
END_FUNCTION
VAR x,y,z: INT; END_VAR
x:=Twice(x:=3,shifted=>y);
z:=Twice(2);`, 2, { x: 6, y: 4, z: 4 })
  })

  it('copies the handles in a named array returned by a function', () => {
    run(`TYPE Row : ARRAY[1..2] OF REF_TO INT; END_TYPE
FUNCTION Slots : Row VAR_INPUT a,b: REF_TO INT; END_VAR Slots[1]:=a; Slots[2]:=b; END_FUNCTION
VAR x,y : INT; data, other : Row; END_VAR data:=Slots(REF(x),REF(y)); other:=data; other[1]^:=2; data[2]^:=4;`, 2, { x: 2, y: 4 })
  })

  it('passes a named interface array from a method to a function block', () => {
    run(`INTERFACE I METHOD Value : INT END_METHOD END_INTERFACE
CLASS Source IMPLEMENTS I METHOD PUBLIC Value : INT Value:=42; END_METHOD END_CLASS
TYPE Row : ARRAY[1..2] OF I; END_TYPE
CLASS Maker METHOD PUBLIC Build : Row VAR_INPUT item:I; END_VAR Build[2]:=item; END_METHOD END_CLASS
FUNCTION_BLOCK Receiver VAR_INPUT jobs:Row; END_VAR VAR_OUTPUT n:INT; END_VAR
 n:=jobs[2].Value();
END_FUNCTION_BLOCK
VAR src:Source; m:Maker; r:Receiver; x:INT; items:Row; END_VAR
items:=m.Build(src); r(jobs:=items,n=>x);`, 2, { x: 42 })
  })

  it('refuses mismatched reference destinations and references to expiring locals', () => {
    expect(refusal(`FUNCTION_BLOCK F VAR_OUTPUT q : INT; alias : REF_TO INT; END_VAR
alias := REF(THIS.q); END_FUNCTION_BLOCK`)).toMatch(/function-block output/)
    expect(refusal(`FUNCTION_BLOCK F VAR_TEMP slot : REF_TO INT; END_VAR
METHOD Store VAR n : INT; END_VAR slot := REF(n); END_METHOD END_FUNCTION_BLOCK`)).toMatch(/temporary/)
    expect(refusal(`FUNCTION F : INT VAR_OUTPUT ptr : REF_TO INT; END_VAR END_FUNCTION
VAR n : INT; p : REF_TO DINT; END_VAR n := F(ptr => p);`)).toMatch(/REF_TO/)
    expect(refusal(`FUNCTION Sink : INT VAR_IN_OUT ptr : REF_TO INT; END_VAR END_FUNCTION
FUNCTION Bad : INT VAR n : INT; p : REF_TO INT; END_VAR p := REF(n); Bad := Sink(p); END_FUNCTION`)).toMatch(/temporary/)
    expect(refusal(`TYPE Row : ARRAY [1..2] OF REF_TO INT; END_TYPE
FUNCTION Bad : Row VAR n : INT; END_VAR Bad[1] := REF(n); END_FUNCTION`)).toMatch(/temporary/)
  })
})

describe('the watch and the memory', () => {
  it('list no REF_TO and no interface, and list an instance\'s inherited outputs and variables', () => {
    const p = compile(
      `INTERFACE I
  METHOD M : INT
  END_METHOD
END_INTERFACE
FUNCTION_BLOCK B IMPLEMENTS I
  VAR_OUTPUT q : INT := 4; END_VAR
  METHOD M : INT
    M := q;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B
  VAR_OUTPUT q2 : INT := 5; END_VAR
END_FUNCTION_BLOCK
VAR d : D; i : I; r : REF_TO INT; x : INT; END_VAR
i := d;
r := REF(x);`,
    )
    p.scan(0.1)
    expect(Object.keys(p.watch).sort()).toEqual(['d.q', 'd.q2', 'x'])
    expect(Object.keys(p.deepMemory).sort()).toEqual(['d.q', 'd.q2', 'x'])
    expect(p.get('i')).toBeUndefined()
    expect(p.get('r')).toBeUndefined()
  })
})

describe('a whole array or struct as a result', () => {
  it('comes back from a method, by value, and is passed on as one', () => {
    run(
      `TYPE Pkg : STRUCT id : INT; dest : INT; END_STRUCT; END_TYPE
TYPE Row : ARRAY [1..3] OF INT; END_TYPE
FUNCTION_BLOCK Sorter
  VAR held : Pkg; n : INT; END_VAR
  METHOD Make : Pkg
    VAR_INPUT id : INT; END_VAR
    n := n + 1;
    Make.id := id;
    Make.dest := n;
  END_METHOD
  METHOD Fill : Row
    VAR_INPUT v : INT; END_VAR
    Fill[1] := v;
    Fill[3] := v * 3;
  END_METHOD
  METHOD Sum : INT
    VAR_INPUT p : Pkg; END_VAR
    Sum := p.id + p.dest;
  END_METHOD
  METHOD Last : Pkg
    Last := held;
  END_METHOD
  METHOD Keep
    VAR_INPUT p : Pkg; END_VAR
    held := p;
  END_METHOD
END_FUNCTION_BLOCK
VAR s : Sorter; a : Pkg; b : Pkg; r : Row; total : INT; END_VAR
a := s.Make(id := 7);
s.Keep(p := a);
b := s.Last();
r := s.Fill(v := 4);
total := s.Sum(p := s.Make(id := 10)) + s.Sum(s.Last());`,
      2,
      { 'a.id': 7, 'a.dest': 3, 'b.id': 7, 'b.dest': 3, 'r[1]': 4, 'r[2]': 0, 'r[3]': 12, total: 24 },
    )
  })

  it('refuses one written out in place, as a FUNCTION result is', () => {
    expect(refusal(`FUNCTION_BLOCK M
  METHOD Get : ARRAY [1..3] OF INT
    Get[1] := 1;
  END_METHOD
END_FUNCTION_BLOCK`)).toMatch(/a result must be a type name/)
  })
})

describe('arrays of references', () => {
  it('checks identity independently of the two values, including NULL and aliases', () => {
    run(`VAR a, b : INT := 7; refs : ARRAY[0..2] OF REF_TO INT; ptr : REF_TO INT;
      same, different, empty, cleared : BOOL; i : INT := 1; END_VAR
      empty := refs[0] = refs[i];
      refs[i] := REF(a); ptr := refs[i]; refs[2] := REF(b);
      different := refs[i] <> refs[2]; refs[0] := REF(a);
      same := refs[0] = ptr; refs[i]^ := 9; refs[i] := NULL; cleared := refs[i] = NULL;`,
      1, { a: 9, b: 7, same: true, different: true, empty: true, cleared: true })
  })

  it('dereferences struct fields and bounded text through indexed aliases', () => {
    run(`TYPE Point : STRUCT x : INT; END_STRUCT END_TYPE
      VAR p : Point; a : ARRAY[1..2] OF REF_TO Point; r : ARRAY[0..2] OF REF_TO USTRING[4];
      msg : USTRING[4]; n : INT; END_VAR
      a[1] := REF(p); a[2] := a[1]; a[2]^.x := a[1]^.x + 2; n := p.x;
      r[0] := REF(msg); r[0]^ := USTRING#'😀x';`, 2, { n: 4, msg: '😀' })
  })

  it('dispatches a method on the instance held in the selected slot', () => {
    run(`CLASS Base METHOD PUBLIC ReadValue : INT ReadValue := 1; END_METHOD END_CLASS
      CLASS Child EXTENDS Base METHOD PUBLIC OVERRIDE ReadValue : INT ReadValue := 2; END_METHOD END_CLASS
      VAR x : Child; refs : ARRAY[0..1] OF REF_TO Base; answer : INT; END_VAR
      refs[0] := REF(x); answer := refs[0]^.ReadValue();`, 1, { answer: 2 })
  })

  it('keeps reference slots out of input, watch and force surfaces and resets on a warm restart', () => {
    const p = compile(`VAR RETAIN refs : ARRAY[1..3] OF REF_TO INT; END_VAR VAR v : INT; empty : BOOL; END_VAR
      empty := refs[1] = NULL; refs[1] := REF(v);`)
    expect(p.varInfo('refs[1]')).toBeUndefined()
    expect('refs[1]' in p.watch).toBe(false)
    p.setInput('refs[1]', 5)
    p.scan(0.1)
    expect(p.get('empty')).toBe(true)
    p.scan(0.1)
    expect(p.get('empty')).toBe(false)
    p.restart!('warm')
    p.scan(0.1)
    expect(p.get('empty')).toBe(true)
  })

  it('faults on NULL and out-of-bounds references', () => {
    faults('VAR refs : ARRAY[0..1] OF REF_TO INT; END_VAR refs[1]^ := 5;', /NULL/)
    faults('VAR refs : ARRAY[0..1] OF REF_TO INT; END_VAR refs[2] := NULL;', /bounds/)
    expect(refusal('VAR refs : ARRAY[0..1] OF REF_TO INT; v : DINT; END_VAR refs[1] := REF(v);')).toMatch(/refers to INT/)
  })
})

describe('arrays of interfaces', () => {
  it('an ARRAY OF an interface: each element points at an instance, and a loop calls the implementation of each one', () => {
    run(
      `INTERFACE IDrive
  METHOD Travel : INT
    VAR_INPUT dist : INT; END_VAR
  END_METHOD
END_INTERFACE
FUNCTION_BLOCK Belt IMPLEMENTS IDrive
  VAR p : INT; END_VAR
  METHOD Travel : INT
    VAR_INPUT dist : INT; END_VAR
    p := p + dist;
    Travel := p;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Lift IMPLEMENTS IDrive
  VAR h : INT; END_VAR
  METHOD Travel : INT
    VAR_INPUT dist : INT; END_VAR
    h := h + 10 * dist;
    Travel := h;
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Line
  VAR drives : ARRAY [0..3] OF IDrive; b1 : Belt; b2 : Belt; l : Lift; END_VAR
  VAR_OUTPUT total : INT; live : INT; END_VAR
  VAR i : INT; END_VAR
  drives[0] := b1;
  drives[1] := l;
  drives[3] := b2;
  total := 0;
  live := 0;
  FOR i := 0 TO 3 DO
    IF drives[i] <> NULL THEN
      live := live + 1;
      total := total + drives[i].Travel(dist := i + 1);
    END_IF;
  END_FOR;
END_FUNCTION_BLOCK
VAR line : Line; t : INT; n : INT; END_VAR
line(total => t, live => n);`,
      2,
      { t: 50, n: 3 },
    )
  })

  it('faults a call through an element that refers to no instance', () => {
    faults(`INTERFACE I
  METHOD M : INT
  END_METHOD
END_INTERFACE
VAR all : ARRAY [1..2] OF I; x : INT; END_VAR
x := all[2].M();`, /through an interface that refers to no instance/)
  })

  it('copies an array of references without aliasing its storage', () => {
    run(`VAR refs, others : ARRAY [1..3] OF REF_TO INT; x : INT; END_VAR
others[1] := REF(x); refs := others; others[1] := NULL; refs[1]^ := 5;`, 2, { x: 5 })
  })
})

describe('a member of an undeclared type', () => {
  // a variable whose type names nothing is reported once, where it is declared, and a method called on it must not
  // crash the checker
  it('is reported where the type is named, and calling on it does not crash the checker', () => {
    const src = 'VAR a : Missing; b : BOOL; END_VAR\nb := a.Go() = 1;'
    expect(diagnostics(src).map((d) => d.message)).toEqual(["unknown type 'Missing'"])
  })
})
