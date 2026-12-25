# PLC language coverage

The simulator implements a subset of IEC 61131-3. It is not certified. The [2025 edition](https://webstore.iec.ch/en/publication/68533)
and its [public preview](https://www.plcopen.org/application/files/6017/5135/9016/info_iec61131-3ed4.0b.pdf)
identify subjects for the [coverage report](../plc/index.html#coverage). These examples and expected values
are our own. Counts describe the tests. They cannot establish a percentage of the standard.

Run `npm run capabilities` to inspect the current engine. Every accepted example runs on the typed controller,
including those with portability caveats. Each must produce the expected values before and after separate
Structured Text and PLCopen XML round trips. The [test data](../public/st-capabilities.json) records the inputs, elapsed time,
restart operations and expected values. One scan means a call to `CompiledProgram.scan`, which offers every
task one turn. Scheduler tests separately check release times, ordering and event sampling.

The [scalar conversion cases](../src/plc/conversionCases.ts) supply a representative input and expected
tag value for every advertised source and destination pair. [The tests](../src/plc/conversionCases.test.ts)
check those values before and after ST and PLCopen XML exchange. They also check that unlisted
conversion pairs are rejected. One value per pair
cannot establish behavior over a type's entire range.

The [subjects and test traces](../scripts/lib/iec-coverage.mjs) link the [compiler probes](../scripts/capabilities.mjs)
to the public page at `/plc/`. A missing subject, unexpected refusal, changed output or failed round trip stops
generation. Use `npm run capabilities -- --write` to regenerate the page and JSON. CI checks both with
`npm run capabilities -- --check`. The [ladder](ladder.md) and [chart and block diagram](plc-diagrams.md)
guides cover graphical editing. Round trips use this project's readers and writers. External tests have their
own coverage and limitations.

## How the claim is checked

| Layer | What it proves | Where |
|-------|----------------|-------|
| Unit suite | Behaviour of each language feature | [src/plc/plc.test.ts](../src/plc/plc.test.ts) |
| Golden corpus | Expected values derived by hand from IEC 61131-3 and checked against the open-source oracles below, never taken from running our own engine | [src/plc/conformanceCases.ts](../src/plc/conformanceCases.ts) |
| Scan invariants | Values stay within their declared type after scans, writes and forces | [src/plc/scanEngines.test.ts](../src/plc/scanEngines.test.ts), [docs/plc-typed-storage.md](plc-typed-storage.md) |
| **External oracle (2nd ed.)** | The goldens themselves are right: the corpus is replayed through MATIEC (`iec2c`), a real IEC compiler | [scripts/oracle-matiec.mjs](../scripts/oracle-matiec.mjs), [.github/workflows/st-oracle.yml](../.github/workflows/st-oracle.yml) |
| **External oracle (3rd ed.)** | The edition boundary: a 3rd-edition compiler builds what MATIEC refuses only for being old; with `--execute`, every case it compiles is built with g++, run scan by scan and diffed against the goldens, its known gaps listed in `RUN_GAPS` | [scripts/oracle-strucpp.mjs](../scripts/oracle-strucpp.mjs), [src/plc/oracleStrucpp.ts](../src/plc/oracleStrucpp.ts) |
| **External oracle (interchange)** | Every exported document is valid against PLCopen's own TC6 schema | [scripts/oracle-plcopen.mjs](../scripts/oracle-plcopen.mjs) |
| **External oracle (import)** | Real files this project did not write go through both importers, and nothing may vanish in silence | [scripts/oracle-import.mjs](../scripts/oracle-import.mjs) |
| **External oracle (OpenPLC editor)** | OpenPLC's own editor reads each export, regenerates ST, builds it, and the result must replay to the goldens | [scripts/oracle-openplc.mjs](../scripts/oracle-openplc.mjs) |

The first three are internal consistency: necessary, but they cannot catch a golden that is confidently wrong.
The MATIEC oracle can, in two tiers, both blocking in CI:

- **Tier 1, compile gate.** Every case is rendered as a spec-legal IEC program (`PROGRAM` + `CONFIGURATION` +
  `RESOURCE` + `TASK`) and fed to `iec2c`. A program our engine accepts but a real compiler rejects is a
  portability defect. Cases marked `rejects` invert the verdict: MATIEC accepting one would mean our strictness
  invented a rule the standard lacks.
- **Tier 2, semantic diff.** The generated C is built and stepped with the corpus inputs, and the variable image
  is diffed against the goldens: a wrong answer rather than a wrong program. A case with a `divergence` note is
  reported against that note rather than failed.
- **Every other value.** A golden names only what its author thought to check, so a case whose goldens agree is
  then compared on every value no golden names, against what this engine holds there after the same scan
  ([scripts/lib/engine-image.mjs](../scripts/lib/engine-image.mjs)): each variable, array element, structure field
  and member of a block instance that the compiler's own program also holds under that name, an enumeration as its
  member's number. A standard block's kept inputs are compared too, with an edge's memory and a timer's last `IN`
  under the library's names for them (`M`, `PREV_IN`). A timer's running flag and start time are not: the library
  keeps a state number and its own clock reading there, with no value of one meaning on both sides. A `FOR` variable read one
  less here than on every compiler asked until this was added (the corpus had 22 loops and no golden that listed
  one's variable), and a `TP` held `ET` at `PT` one scan longer. A run that compares fewer such values than its
  floor fails, so the check cannot go quiet. The STruC++ run does the same.

Run it with `npm run st-oracle` (needs `iec2c` on PATH or `IEC2C=`), or `npm run st-oracle:dry` to render the
programs with no toolchain. On Windows, [scripts/oracle-wsl.sh](../scripts/oracle-wsl.sh) builds CI's pinned
compilers (MATIEC is `beremiz/matiec` at a commit) inside WSL and runs them against the working tree:
`wsl -u root -- bash scripts/oracle-wsl.sh all` (or `--execute` / `ed3 --execute` for one of them).

Tier 2 depends on the shape of `iec2c`'s output, pinned by [oracleShape.test.ts](../src/plc/oracleShape.test.ts)
against excerpts of real generated files: the instance type's `_data__` suffix, `POUS.c` textually included,
every variable in a `{value, flags}` record, a `TIME` as a `timespec`. The harness supplies the symbols MATIEC
leaves to the embedder (`iec_lib_*`, and `_____time_*`, emitted for `+`/`-`/`*` on `TIME` but declared nowhere),
and includes libc before MATIEC's `iec_std_functions.h`, whose macros (`__acos`, `__sqrt`, ...) clash with
glibc's `<math.h>`; MSVC cannot show that clash, so the unit test asserts the order.

A case the oracle cannot be fed carries an `oracle: { skip }` note saying why.

### Oracle coverage

`oracleCoverage` in [public/st-capabilities.json](../public/st-capabilities.json) (computed in
[scripts/capabilities.mjs](../scripts/capabilities.mjs) over the replayed, non-`rejects` cases) reports which of
the subset something other than us has agreed with, in two grades: executed by a real runtime, and
`compiledOnly` (`BCD_TO_INT` / `INT_TO_BCD`, see [BCD](#bcd-the-standard-disagrees-with-itself)). Cases where the
choice of input is the point:

- **`R_TRIG` / `F_TRIG` from a high cold start.** A cold `F_TRIG`'s scan 1 is divergence 3, so that case is
  withheld; a companion starting `CLK` high replays externally (IEC's `NOT CLK AND NOT M`, `M` FALSE, is FALSE on
  scan 1 there, and from scan 2 both reduce to `Q = NOT CLK AND CLK_prev`). `R_TRIG`'s scan 1 is a rising edge.
- **`SR` / `RS`** walk one sequence; the tie (both inputs true) is the scan under test.
- **`LREAL`**: `0.1 + 0.2` at both widths separates binary64 from binary32.
- **`DWORD`**: JS bitwise operators coerce to signed int32, and `BYTE` / `WORD` never reach the sign bit.
- **`SEL` / `MUX`** at both ends and the middle of the 0-based index.
- **Operator functions** (`ADD` `SUB` `MUL` `DIV`, the comparisons, `MOVE`) agree on both compilers;
  `GT(3, 1, 2)` is FALSE, pinning the chain rule.
- **Transcendentals** at known answers; `LOG` (base 10) and `LN` are tested at 100, where they give 2 and 4.6.

### Editions: MATIEC and STruC++

**MATIEC is a 2nd-edition compiler.** The 2nd edition has no implicit conversions, so MATIEC refuses `INT + DINT`
and every widening store, which the 3rd edition defines. Those cases carry `oracle: { editionReject }`, inverting
tier 1's verdict, so the gate does not report the oracle's age as a bug in the subject.

**STruC++** (the ST→C++ compiler OpenPLC's editor ships) is 3rd edition: `npm run st-oracle:ed3` (locally
`wsl -u root -- bash scripts/oracle-wsl.sh ed3`). Every `editionReject` case must build under it, so the verdict
is mechanical:

| | verdict |
|---|---|
| both reject | our defect |
| MATIEC rejects, STruC++ builds | an edition difference, recorded |
| MATIEC builds, STruC++ rejects | usually a gap in the younger compiler |

MATIEC is the strictness oracle. STruC++ is not: at v0.6.2 it accepts programs we refuse, including a missing
statement separator and an assignment to a `FOR` control variable. So the ed3 gate reports leniency rather than
failing on it. Its coverage gaps (no `CONTINUE`, no `n(x)` array repetition) are listed in the script with the
version observed, and the run says if one stops being seen.

**`--execute`** (`npm run st-oracle:ed3 -- --execute`, locally `oracle-wsl.sh ed3 --execute`) builds every case
STruC++ compiles with g++ against its release's runtime headers, steps it with the corpus inputs and diffs it
against the goldens ([src/plc/oracleStrucpp.ts](../src/plc/oracleStrucpp.ts)). Its scheduling is the driver's own
(ticks numbered as MATIEC's harness numbers them, tasks due together by IEC priority), so a task-order case checks
the generated code, not an OpenPLC runtime. STruC++ 0.6.2's gaps are in `RUN_GAPS`:

- reported compiled but the C++ does not build: BCD and calendar functions it never declares, string functions
  given a literal, string ordering, a type used before its declaration, some object-oriented forms;
- different answers: `REAL_TO_INT` rounding a tie away from zero (pinned at every integer width and from
  `LREAL`), `NOT` of an integer literal as a logical NOT, `CTD` / `CTUD` counting on the falling edge of `CD`, a
  PROGRAM's array and expression-valued `CONSTANT` losing their starting value (a function block's and a
  FUNCTION's keep theirs), `DATE - DATE` as days, a calendar value printed as its count, a PROGRAM with no
  task put on the first task, and a `FOR` bound written as a literal past 2^53 read as the nearest double (one
  pass too many; the same bound in a `LINT` variable is read exactly).

These are gaps in what OpenPLC's newer editor builds, not in this engine, so the engine keeps its answers and the
export warns where a program meets one (`export.ts` `strucppWarnings`, "OpenPLC v4 (its compiler, STruC++
0.6.2)"), with what to write instead. Each cause is pinned by a small variation beside a control that builds. Also
warned: `REF()` of a struct or block, `NULL` on the left of a comparison, a METHOD call leaving an output unbound,
and a METHOD called on an instance named like its block type. **Not warned**: a FUNCTION_BLOCK or STRUCT named like
a POU STruC++ bundles from OSCAT basic and its other libraries. Those are GPL, so the app ships no copy of their
names; the oracle reads them from the installed release each run into its gitignored
`.oracle-ed3/library-names.txt`. The OpenPLC editor oracle is a separate question: it checks the editor's rewrite,
not what STruC++ makes of it.

**Neither compiler takes a sized `STRING` variable**, a compiler limitation, not a portability defect.
`VAR s : STRING[16];` is the standard's spelling (`single_byte_string_var_declaration ::= var1_list ':'
single_byte_string_spec`), and MATIEC parses it, but its `search_base_type.cc` has no visitor for
`single_byte_string_spec_c`, so every use reports "Variable not declared in this scope". STruC++ 0.6.2 rejects the
spelling. A `TYPE Str16 : STRING[16]` hoist is no workaround (MATIEC's `simple_specification` does not admit a
string type name). So the renderer emits what the author wrote, the corpus uses unsized `STRING` wherever capacity
is not the subject, and the one capacity case is withheld from both oracles with the diagnosis.

**Neither compiler can check a `WSTRING` beyond its declaration.** Measured by compiling small programs through
each. MATIEC parses the type and a double-quoted literal, then stops on the literal with an internal compiler
error (`generate_c_base.cc`), and its string functions and comparisons take no WSTRING. STruC++ 0.6.2 compiles a
declaration, a literal with its escapes, an assignment and the two conversions to and from `STRING`, and its
output builds; it refuses a `STRING` stored into a `WSTRING`. Its runtime has no string function or comparison
for the type, so those programs compile and then fail to build, and it reads no `WSTRING[n]`. MATIEC refuses
the mixing cases of an assignment and a comparison that hold no literal, which stay in the replay. A string
function given one of each is withheld too, since MATIEC's `CONCAT` refuses any WSTRING and so says nothing about
mixing. The [conformance suite](../src/plc/conformance.test.ts) checks the remaining WSTRING cases
against their hand-derived results in-process. Export warns when a program uses the type.

### BCD: the standard disagrees with itself

Packed BCD uses four bits per decimal digit. The engine supports both the unsigned conversion family and
the signed pair from Annex F. [MATIEC's conversion library](https://github.com/beremiz/matiec/blob/master/lib/C/iec_std_functions.h)
uses unsigned integers. Its compiler rejects `BCD_TO_INT`, including in its own copies of the `WEIGH` and
`GRAVEL` examples. The [import oracle](../scripts/oracle-import.mjs) replays both. STruC++ 0.6.2 builds the
signed pair, which the conformance corpus checks as an `editionReject`.

- `USINT_TO_BCD`, `UINT_TO_BCD`, `UDINT_TO_BCD` and `ULINT_TO_BCD` produce a bit string of the same width
  here. Name the width explicitly when it matters. For example, `UINT_TO_BCD_DWORD(12345)` keeps all five
  digits, while `UINT_TO_BCD(12345)` keeps the last four in a `WORD`. `BCD_TO_UINT` selects the integer
  result, and `DWORD_BCD_TO_UINT` also requires a `DWORD` input. All four widths work in either direction.
- `IS_VALID_BCD` checks every digit before conversion. The unsigned decoder returns zero if any digit is
  greater than nine. The signed `BCD_TO_INT` counts a malformed digit at its raw value, and `INT_TO_BCD`
  encodes a negative integer as zero. These are simulator choices.

### What no external compiler can be asked

An out-of-range store is undefined behaviour in C, and a runaway loop can hang an external replay.
The [PLC tests](../src/plc/plc.test.ts) check watchdog faults, a zero `FOR` step, out-of-bounds writes and the side effects of a call
on the second operand of `AND` when the first operand already determines the result.
[Runtime fault tests](../src/plc/rustBlindSpots.test.ts) cover subrange violations.
When a corpus case expects a fault and the external program completes a scan,
`npm run st-oracle` reports "expected 0 scan lines, got 1". A recorded `divergence` explains
a known difference in behavior.

### Object orientation and references: METHOD, EXTENDS, INTERFACE, REF_TO

The PLC supports classes, methods, interfaces, inheritance and references (`REF_TO`).
The MATIEC oracle marks its object-oriented cases as `editionReject`. STruC++ 0.6.2 covers the
function-block and reference cases described below. [In-process tests](../src/plc/oop.test.ts)
check expected values and faults for classes, namespace lookup, interface variables,
reference arrays and function-local references.

The engine supports subsets of IEC 61131-3, PLCopen motion blocks and PLCopen XML 2.01.
For unsupported extensions, the diagnostics suggest an alternative where one exists.

| Refused | Message says |
|---|---|
| `PROPERTY` (GET / SET) | Use separate `PROPERTY_GET` and `PROPERTY_SET` declarations, each ending in `END_PROPERTY`. |
| `VAR_INST` | not part of IEC 61131-3; declare the variable in the FUNCTION_BLOCK's VAR, where it keeps its value between calls |
| `REFERENCE TO`, `REF=`, `__ISVALIDREF` | not IEC 61131-3; declare `REF_TO`, give it `REF(place)`, dereference with `^`, compare with `NULL` |
| `THIS^` | IEC writes `THIS.x`, `THIS.Method()` |
| `POINTER TO` | not IEC 61131-3; use `REF_TO` |
| `AND_THEN` | not part of IEC 61131-3; use nested IF statements, or `AND` (which evaluates both sides) |
| `OR_ELSE` | not part of IEC 61131-3; use IF ... ELSIF statements, or `OR` (which evaluates both sides) |
| `TYPE B EXTENDS A : STRUCT` | a STRUCT cannot EXTEND another. Declare the base's fields in the struct, or hold the base as one field |

**Classes and namespaces.** A `CLASS` has per-instance fields in `VAR` sections and executable code in
methods. A class can extend one other class and implement several interfaces. A function block can extend
another function block. Calling an instance as a block (`counter()`) or calling a base body (`SUPER^()`)
requires a function block. A class field defaults to `PROTECTED` here. Use `VAR PRIVATE` for fields only
the declaring class can use, or `VAR PUBLIC` to allow access through the instance.

```st
NAMESPACE Plant
  CLASS Counter
    VAR PRIVATE n : DINT; END_VAR
    METHOD PUBLIC NextValue : DINT
      n := n + 1;
      NextValue := n;
    END_METHOD
  END_CLASS
END_NAMESPACE

PROGRAM Main
  USING Plant;
  VAR counterA, counterB : Counter; a, b : DINT; END_VAR
  a := counterA.NextValue();
  b := counterB.NextValue();
END_PROGRAM
```

The two counters keep independent state. Without `USING Plant;`, write `Plant.Counter` for the type.
`NAMESPACE` scopes types, classes, interfaces, function blocks and functions. Namespaces can nest or use
a dotted path such as `Plant.Line`. Declare programs, globals and configurations outside them.
`USING` can import several namespaces at file scope, inside a namespace or after a POU header.
If two imported namespaces supply the same name, qualify it at the use site. Lookup ignores case.

**THIS and SUPER**: `THIS` with no `^` (`THIS.x`, `THIS.M()`), `SUPER` with one (`SUPER^.M()`, `SUPER^()`), the forms
STruC++ reads; it refuses `THIS^.x` and `SUPER.M()`.

**Semantics, as the goldens pin them:**

- A METHOD's own variables are temporary: they start from their declared values on every call, an omitted input at
  its initial value. The block's variables are in scope beneath them; `THIS.x` reaches one a method variable hides.
  A method may call itself; nesting past 64 calls faults the scan (`MAX_CALL_DEPTH`).
- A call on THIS, or by a method's bare name, runs the instance's class's implementation, so a base method calling
  `Gain()` runs the override. `SUPER^.M()` runs the base's; `SUPER^()` runs the base's body on this instance. A
  derived block runs its own body only (STruC++ generates the same).
- An interface variable refers to an instance or to nothing (`itf <> NULL`, or `<> 0`); a call through nothing
  faults the scan.
- A `REF_TO` starts `NULL`. Assign `REF(place)`, another reference or `NULL`, or pass one to a function,
  function block or method. Dereference with `^` as in `r^ := r^ + 1`, `p^.id`, `a^[i]` or `drive^.Gain()`. The method
  runs on the referred instance. Dereferencing `NULL` faults the scan. Use `=` or `<>` with `NULL` or with
  another reference of the same type. Two references are equal when both are null or both point at the same
  place. To compare the values stored there, check both for null first, then use `r^ = s^`.
- A reference array (`refs : ARRAY [1..3] OF REF_TO INT;`) starts with each element null. Assign individual
  elements (`refs[1] := REF(n);`) and dereference by index (`refs[1]^ := 7;`). A whole-array assignment
  copies the references. Rebinding an element in one array leaves the other array unchanged. This also
  applies to arrays of interfaces. Functions and methods may return either kind of named array.
- A reference can point to another reference or an interface variable. With `pp : REF_TO REF_TO INT;`
  and `pp := REF(p);`, writing `pp^ := REF(n);` changes the target of `p`, while `pp^^ := 6;` writes to
  `n`. Each `^` checks for null. A reference to an interface variable follows its instance as it changes.
- `REF()` takes a writable place of the referred type, including an instance of a derived class or block.
  The checker rejects constants, expressions, block outputs and references that would let a temporary
  escape its call. A `FUNCTION` can declare a reference in `VAR` or `VAR_TEMP`. It starts null on each call
  and can refer to a local, the function's copy of an input or the function's result.
- Functions, function blocks and methods can take references and interfaces as inputs, outputs or
  in-out parameters. An output (`old => p`) copies the reference or interface into a matching variable.
  An in-out (`current := p`) reads that variable on entry and can rebind it on return. Functions and methods
  can also return either type directly. A missing reference result starts as `NULL` on each call.
- A reference given to another call must point to storage that survives it. The checker conservatively
  rejects forwarding a function or method's own local reference through an input, in-out or result because
  it can borrow a temporary. Pass the underlying value as a scalar `VAR_IN_OUT` to change a local in place.
- Structure fields can hold references and interfaces, including a link to another value of the same
  structure type. Copying the structure preserves the link. A reference to a temporary cannot be stored
  in a field that might escape the call.
- A method may return a structure or named array by value, an interface or a reference to persistent
  instance storage. Store a returned reference before dereferencing it, for example
  `ptr := box.Addr(); ptr^ := 7;`. [OOP tests](../src/plc/oop.test.ts) check the lifetime rules.

**Limits.** The checker enforces ABSTRACT, FINAL,
OVERRIDE and member access. A method named after a standard function
(`ADD`, `MOVE`) is refused, since a target may read it as the function; export warns about `R` and `S` (the IL
set/reset operators) as names. Object orientation is not portable to
targets whose ST has none.

**STruC++ 0.6.2 limits, each warned on export:** interfaces only as signatures (it refuses assigning an instance to
an interface variable, "Cannot assign BELT to IDRIVE", and crashes when one is a block input), so interface cases
are withheld from it; no `REF()` of a whole struct or block ("no matching function for call to REF(S&)"), no
`NULL <> r`, no `r^.M()`. It builds `REF_TO` an elementary type, `REF()` of an array element or field, a `REF_TO`
input given `REF()`, a reference or `NULL`, and `r <> NULL`.

**Property accessors.** A class, function block or interface can declare separate `PROPERTY_GET` and
`PROPERTY_SET` members. The [public description of edition 4](https://stefanhenneken.net/2025/06/11/iec-61131-3-comparison-of-edition-3-and-edition-4/)
describes these declarations. Both accessors have the same type. A read calls the getter. An assignment
calls the setter, which receives the value under the property name. Declare just the getter for read-only
access. A concrete accessor defaults to `PROTECTED`. Interface signatures are public. Each accessor uses
the usual method checks for inheritance, access and dispatch. An accessor has no address to give to `REF`.

```iecst
FUNCTION_BLOCK Gauge
VAR PRIVATE stored : INT; END_VAR
PROPERTY_SET PUBLIC Reading : INT
  stored := LIMIT(0, Reading, 100);
END_PROPERTY
PROPERTY_GET PUBLIC Reading : INT
  Reading := stored;
END_PROPERTY
END_FUNCTION_BLOCK
VAR meter : Gauge; measured : INT; END_VAR
meter.Reading := 105;
measured := meter.Reading;
```

The first scan leaves `measured` at 100. [Accessor tests](../src/plc/properties.test.ts) cover indexed
instances, an interface and an override that reads the base getter.

**In PLCopen XML**, methods, property accessors, inheritance and interfaces travel in TC6's `addData`, declared in the file's
`addDataInfo`; each `<data>` holds one element in the namespace `http://www.openindustryproject.org/plcopenxml`,
with code carried as its ST:

| `<data name=...>` (under `http://www.openindustryproject.org/plcopenxml/`) | where | holds |
|---|---|---|
| `functionblock` | the POU's `addData` | `<functionBlock extends="Base" implements="IA,IB" abstract="true" final="true"/>`, each attribute only when it applies |
| `method` | the POU's `addData`, one per method or property accessor | The complete ST declaration, including its access modifier and body. |
| `fieldaccess` | a function block variable's `addData` | An explicit access modifier on its `VAR` declaration. |
| `interface` | the project's `addData` | `<interface name="IA">INTERFACE IA ... END_INTERFACE</interface>` |
| `declaration` | the project's `addData` | the complete ST of a `CLASS`, `NAMESPACE` or file-level `USING` declaration |
| `using` | the POU's `addData` | the namespaces imported by that POU |

Exported documents still validate against TC6 (free-form `addData`). The importer also reads the addData form
other tools write (`http://www.3s-software.com/plcopenxml/` names, members as elements), which the export never
writes. A `REF_TO` is TC6's `<pointer><baseType>...</baseType></pointer>`. The export does not translate IEC into a
vendor dialect. A file's `PROPERTY` is left out on import with a note.

## The subset

**Supported.** `IF`/`ELSIF`/`ELSE`, `CASE` (single, list, `lo..hi` range and negative labels), `FOR`/`BY`, `WHILE`,
`REPEAT`, `EXIT`, `CONTINUE`, `RETURN`; user `FUNCTION_BLOCK`s, called with named inputs (`IN := x`) and output
bindings (`Q => y`), with METHODs, EXTENDS and IMPLEMENTS; INTERFACEs and variables of them; `REF_TO` with `REF()`,
`^` and `NULL`; stateless `FUNCTION`s (returning by assignment to the function's name); `TYPE`/`STRUCT`, a field
with a default (`Speed : REAL := 1.5;`, under whatever a variable's own `(field := ...)` names); multi-dimensional
`ARRAY [lo..hi]` with `:= [1, 2, 3(0)]` initialisers; `VAR`, `VAR_INPUT`, `VAR_OUTPUT`, `VAR_TEMP`, `VAR_GLOBAL`,
`VAR_IN_OUT`, any of them `CONSTANT`. Assigning to a `FOR` control variable is refused.
A `CONSTANT` can be of any elementary type, an enumeration, a structure read by field or a named array, and each POU
has its own. A field or an array element can have a subrange type. A `TYPE` section can follow the POU that uses it.

**A function-block instance is data.** It can be an array element (`delay : ARRAY [1..20] OF TON`), a struct
field, a `VAR_GLOBAL`, or any mix, called and read through the same paths as everything else
(`delay[i](IN := eye[i], PT := T#3s)`, `zone.gap.Q`, `zones[k](Run => lamp)`); each element keeps its own state,
and an array or struct of instances passes through `VAR_IN_OUT` by reference. A `FUNCTION` cannot hold one at any
depth, and an instance is never a value (not assigned, bound to an output, or initialised). MATIEC refuses arrays
of instances and instance fields; STruC++ 0.6.2 builds the field but cannot parse a call on an array element. So
the struct case is an `editionReject`, the array cases are withheld from both, and export warns.

**Arrays and structs are values.** A whole array or struct assigns (`b := a`, `track[i] := track[i - 1]`), passes
into a `FUNCTION` or `VAR_INPUT`, comes out of a `VAR_OUTPUT` (`reader.data.id`, `data => got`), and can be a
`FUNCTION` result (`FUNCTION MakePkg : Pkg`, or an enumeration). Each is a copy into the destination's own storage,
so later changes to the source do not reach the copy, and a place aliased through `VAR_IN_OUT` sees the copy rather
than a new object. Types must match exactly (same struct, or same bounds and element type, a `STRING` element's
capacity included). A value holding an instance never copies, and a block's outputs stay its own to write. MATIEC
agrees on struct copy, shift, by-value input, `=>` binding and return. It gives each in-place `ARRAY` a type of its
own, so a whole-array copy or a whole array passed to a `FUNCTION` is an `editionReject` (STruC++ builds both) and
export warns. A `FUNCTION` result must be a type name in both compilers, so a spelled-out `ARRAY` result is refused.

**Named types.** `TYPE Row : ARRAY [1..3] OF INT; END_TYPE` is one type: `Row`s copy into each other, pass by value,
are `FUNCTION` results, and start from a `[...]` list. Two names are two types however alike, and a `Row` never
matches an in-place array. A plain alias (`TYPE Count : INT;`, `TYPE Label : STRING[20];`, or a name for another
named type) names its base type and carries a `STRING` capacity through a chain of names. Export declares each once
as a TC6 `dataType`; a scalar alias travels in XML as its base type. MATIEC agrees on a named array copy and an
alias and refuses copies across names or against an in-place array; STruC++ builds the positive cases. A `FUNCTION`
taking or returning a named array is checked in-process only (MATIEC's C cannot pass an array by value).

**Named type defaults.** An alias, enumeration, subrange or named array can supply its initial value.

```st
TYPE
  Amount : INT := 5;
  Count : Amount;
  Mode : (Idle, Running, Fault) := Running;
  Slot : INT(1..3) := 2;
  Batch : ARRAY [1..3] OF Count := [2(4), 7];
END_TYPE
VAR n : Count; extra : Count := 9; row : Batch; END_VAR
```

Here `n` inherits 5 through the alias, `extra` overrides it with 9 and `row` starts with 4, 4 and 7.
Defaults also apply to struct fields, array elements and function and method results. The checker validates
constant expressions, types, subrange limits and element counts even on unused types. PLCopen XML carries
the default in the data type's `initialValue` and preserves the type name at uses that depend on it.

**Variable-length array parameters.** A `VAR_IN_OUT` parameter on a function, method or function block can
be declared `ARRAY[*] OF DINT` or `ARRAY[*, *] OF DINT` for two dimensions. All dimensions must be open.
Each call supplies a writable array of the same rank and element type, including its string capacity.
Bounds must fit in DINT. Named and anonymous arrays both work. The caller owns the storage.
Reading an open array before a block has received a binding faults the scan. A restart clears the binding.

```iecst
FUNCTION IncrementAll : DINT
VAR_IN_OUT items : ARRAY[*] OF DINT; END_VAR
VAR i : DINT; END_VAR
FOR i := LOWER_BOUND(items, 1) TO UPPER_BOUND(items, 1) DO
  items[i] := items[i] + 1;
  IncrementAll := IncrementAll + 1;
END_FOR;
END_FUNCTION
```

`LOWER_BOUND` and `UPPER_BOUND` accept fixed arrays too. The dimension number starts at 1.
The selected bounds are inclusive. An out-of-range subscript or runtime dimension faults the scan.
Update individual elements of an open array. A whole-array assignment to that parameter is refused.
The TC6 2.01 exporter preserves the declaration in a derived type name that another reader may not
understand. See the [executable examples](../src/plc/openArray.test.ts) and the public
[RuSTy description of open arrays](https://plc-lang.github.io/rusty/technical/internals/05-variable-length-arrays.html).

**Constant array bounds.** A bound may be a named integer CONSTANT or an expression over them
(`ARRAY [0..ZONES - 1] OF BOOL`). A declaration sees the `VAR_GLOBAL CONSTANT`s and its own POU's earlier
constants; a `TYPE` or struct field sees only the global ones. A non-constant or backwards bound is refused.
MATIEC allows named-constant bounds only behind `-a` and takes only a literal as an initial value (so
`LAST : INT := ZONES - 1` too is an edition split); STruC++ builds both, so those cases are `editionReject`s and
export warns.

**Structured initial values.** `p : Pkg := (id := 7, dest := 3)`, unnamed fields at zero; field lists nest
(`(origin := (x := 5, y := 6))`), an array field takes `[...]`, an array of structs a list of field lists. Every name
must be a field, named once, with a value of its type. Export writes TC6 `structValue` / `arrayValue`, and import
reads both. MATIEC agrees on field lists and nested ones but refuses the two kinds of list mixed, so those run
in-process only and export warns. STruC++ 0.6.2 has none (a recorded gap).

**Standard spellings.** `**` is `EXPT`. `Mode#Idle` names an enumeration value anywhere a member can go. A formal
`FUNCTION` call names its arguments (`Clamp(hi := 100, v := raw, lo := 0)`) in any order. IEC's operator table puts
exponentiation above negation while its grammar puts a unary sign inside a power; this engine follows the grammar,
so `-2.0 ** 2.0` is 4.0 and `2.0 ** 3.0 ** 2.0` is 64.0, as MATIEC computes. STruC++ 0.6.2 has neither `**` nor
`Mode#Idle` (recorded gaps).

**One declaration line can name several variables** (`VAR x, y, z : INT := 3; END_VAR`, IEC's
`var1_list : simple_spec_init`): each is its own variable, instances retain separately, and the initialiser is
shared by value.

**Enumerations and subranges.** `TYPE Mode : (Idle, Running := 10, Fault); END_TYPE` is a type of its own: members
resolve unqualified, `CASE` selects on them by name, and it never silently becomes an integer. A variable starts at
its declared value (`m : Mode := Running`); a value from another enumeration is refused. `TYPE Percent : INT
(0..100); END_TYPE` is enforced on every store. A value outside the range faults the scan (divergence 12).
Bounds, defaults and comparisons use exact integers through the full `LINT` and `ULINT` ranges. Without
an explicit initializer the initial value is zero if the range includes it, otherwise the lower bound.

**`VAR_IN_OUT` binds a place.** Functions, methods and function blocks accept writable variables of the
declared type. An array or struct passes by reference. A scalar is copied in and back out. A function call
must supply every in-out parameter, even when it omits named inputs. It resolves an indexed destination
once, before the function runs, and writes scalar results back in declaration order. Partial fields of a bit
string cannot be passed as function in-out arguments. When a block borrows a call-local array or structure,
it restores its previous binding on return. This includes arrays forwarded through another in-out parameter.

**Function outputs.** A function can also declare `VAR_OUTPUT` alongside its result. In a named call like
`total := Measure(value := signal, high => limit);`, `high` is copied to `limit` on return. An output can
be left unconnected. A connected output needs a writable variable, field or array element of the exact type.
Positional calls supply only inputs and in-outs. LD and FBD boxes can connect the additional output pins
alongside the function result. [Graphical function tests](../src/plc/graphicalFunction.test.ts) also cover
reference outputs and unpowered rungs.

**Every statement ends in `;`**, as the standard and every real compiler require. A block terminator with no `;`
(`END_IF`) is read as a tolerated input form and written back with it on export
([Known permissiveness](#known-permissiveness) item 5).

**Types.** The engine keeps signed (`SINT`/`INT`/`DINT`/`LINT`), unsigned (`USINT`/`UINT`/`UDINT`/`ULINT`)
and bit-string (`BYTE`/`WORD`/`DWORD`/`LWORD`) families separate. [64-bit integers](#64-bit-integers) are
exact over their whole range. Other scalar types include `BOOL`, `REAL`, `LREAL`, `STRING`, `WSTRING`, `TIME`,
[`DATE`, `TIME_OF_DAY`/`TOD` and `DATE_AND_TIME`/`DT`](#dates-and-times-of-day), and the
[long time types](#long-durations-and-calendar-values) `LTIME`, `LDATE`, `LTOD` and `LDT`.
Numeric operations use width-correct two's-complement wrapping, IEC widening, ties-to-even narrowing,
truncating integer division and `MOD` taking the dividend's sign.

**`ANY_NUM` and `ANY_BIT` do not mix.** Arithmetic (`+ - * / MOD`) is on numbers; `AND`/`OR`/`XOR`/`NOT` and
shifts/rotates on bit strings. `aByte + 1`, `NOT anInt` and `SHR(anInt, 1)` are type errors naming the conversion
(`BYTE_TO_USINT`, `INT_TO_WORD`), as MATIEC refuses them. An untyped literal takes its type from context, so
`w AND 255` and `nw := NOT 0` are ordinary ST.

**`REAL` is single precision**, as on every target (MATIEC maps it to C `float`): it rounds to f32 after every
operation, so `0.4` reads `0.4000000059604645`.

**`TIME` is a distinct type carrying milliseconds.** `PT` and `ET` are `TIME`, so `PT := 300` does not compile and
`T#1s + 1` is not 1001. Durations add, subtract, scale by a number and compare, and never mix with numbers
implicitly. Milliseconds is this engine's representation (IEC leaves resolution open); `TIME_TO_DINT(T#1500ms)` is
1500 here and on STruC++ 0.6.2 (built and run). **MATIEC converts in whole seconds**: `T#1500ms` is 1 (its
`__time_to_int` returns `tv_sec`), and `DINT_TO_TIME(1500)` / `REAL_TO_TIME(1500.0)` are `T#1500s`, where STruC++
and this engine read `T#1500ms`. So a MATIEC target such as OpenPLC v3 reads different numbers. The cases
"TIME_TO_DINT counts milliseconds" and "DINT_TO_TIME and REAL_TO_TIME read the number as milliseconds" hold the
divergence, re-checked by the MATIEC oracle on every run, and export warns wherever a `TIME` and a number are
converted (`export.ts` `exportWarnings`).

**`STRING` is bounded, and a store truncates.** `s : STRING[20]` holds 20 characters; unbounded is 80, IEC's
default. Capacity is not part of the type, so any `STRING` assigns to any other and the store cuts what does not
fit, as MATIEC does, on variables, struct fields, array elements and function results alike. A `VAR_IN_OUT` is the
exception: it stands for the caller's own variable, so the variable passed must have exactly the parameter's
capacity (an unbounded `STRING` counts as 80). Literals use IEC's
`$` escapes (`$$`, `$'`, `$"`, `$L`/`$N`/`$P`/`$R`/`$T`, `$0D`). `STRING(20)` is accepted beside `STRING[20]`.

**`STRING` is ordered, not arithmetic.** The comparisons order by character code; `MIN`/`MAX`/`LIMIT` and
`SEL`/`MUX` accept strings. There is no string `+` (IEC defines none; the error names `CONCAT`). Nothing crosses
implicitly between `STRING` and a number; the `<src>_TO_<dst>` family includes `STRING` at both ends.
`STRING_TO_BOOL` reads by name (`'FALSE'` is false), and `STRING_TO_<number>` parses a leading numeric prefix,
yielding 0 for nonsense (this engine's rule).

**The string library.** `LEN`, `LEFT`, `RIGHT`, `MID`, `CONCAT`, `INSERT`, `DELETE`, `REPLACE`, `FIND`; positions
1-based, `MID` is `(IN, L, P)`. A `STRING` or `WSTRING` variable is on the tag surface like a number: a part's text tag wires to it by name
(src/plc/DEVICE-IO.md), and it can be written and forced while the program runs. A forced text is written before
and after each scan, not held through it as a forced number is, so a statement that stores to it is seen by the
rest of that scan.

**`WSTRING` is a type of its own.** `w : WSTRING[20]` is declared, bounded, truncated and defaulted to 80 as a
`STRING` is, and it is a struct field, an array element, a function result, a `VAR_IN_OUT` and the target of a
`REF_TO` on the same terms. Its literal is double-quoted (`"wide"`), with the escapes `$"`, `$'`, `$$`,
`$L`/`$N`/`$P`/`$R`/`$T` and a four-hex-digit code unit (`$00E9`); a STRING literal keeps its two-digit `$0D`.
A single quote is an ordinary character in a WSTRING literal, and a double quote in a STRING literal. The string
library, the comparisons, `MIN`/`MAX`/`LIMIT` and `SEL`/`MUX` take either kind and answer the kind they were
given. A store can widen `STRING` to `WSTRING` or `CHAR` to `WCHAR`, following the
[edition 4 conversion changes](https://stefanhenneken.net/2025/06/11/iec-61131-3-comparison-of-edition-3-and-edition-4/).
Narrowing needs an explicit conversion. Comparisons, overloaded string operations and in-out parameters
still require a common text type. The `<src>_TO_<dst>` family includes `WSTRING` at both ends
with the same formats and parsing as `STRING`, and a conversion reads text only of the kind its name says
(`STRING_TO_INT` of a WSTRING is refused). Length and position count UTF-16 code units, so a character outside
the basic plane counts as two. That count, and refusing the wrong kind of text in a conversion, are this
engine's rules.

**Characters and Unicode.** `CHAR#'A'`, `WCHAR#"$03A9"` and `UCHAR#'$01F600'` each hold one character.
The simulator uses an 8-bit value for CHAR, one non-surrogate UTF-16 unit for WCHAR and one Unicode scalar
for UCHAR. They start at the null character. Explicit conversions such as `CHAR_TO_BYTE`, `WORD_TO_WCHAR`
and `UCHAR_TO_DWORD` translate character codes. A conversion from a string takes its first character.
A conversion to a smaller character type substitutes `?` for a character outside the destination range.

`USTRING[6]` holds up to six UTF-8 bytes. For example, storing `USTRING#'😀éx'` in it keeps `😀é`.
The string functions count Unicode scalar values. `LEN` returns 2 for this example. The simulator accepts
six hexadecimal digits after `$` in a Unicode literal. These rules are tested in
[characters.test.ts](../src/plc/characters.test.ts). The TC6 2.01 reader and writer use derived names for
the extra character and time types. Other readers need to understand these names.

**Partial access.** Within a bit string, `%X` selects a bit, `%B` a byte, `%W` a word and `%D` a double word.
Numbering starts at zero from the least significant end. For a DWORD called `status`, writing `status.%W1`
changes bits 16 through 31. The checker rejects an out-of-range field and requires the containing bit string
to be wider than the selected byte or word. See [partialAccess.test.ts](../src/plc/partialAccess.test.ts).

**Retention.** A new simulation run or Reload starts cold. In the PLC editor, [Warm restart](plc-typed-storage.md#apply-plc-changes)
applies a compatible edit to a running or paused simulation. This and a warm restart of the compiled controller keep
`RETAIN` data including array elements and nested block data. `NON_RETAIN` overrides inherited retention.
See [restart behavior](plc-typed-storage.md#restart) for exclusions and [warmRestart.test.ts](../src/plc/warmRestart.test.ts)
for the differences between starts.

**`&` is `AND`**, both in IEC's operator table and used by Annex F; it lexes to `AND` everywhere, and export keeps
the author's spelling. **`0` and `1` are `BOOL` literals** beside `FALSE`/`TRUE` (the standard's examples write
`Q : BOOL := 0;`), bare literals only: `INT#1`, an integer variable or `2` still need a conversion.

**Literals.** Decimal, based (`16#FF`, `2#1010_1010`, `8#17`), typed (`INT#5`, `REAL#1.5`, `WORD#16#FF`), duration
(`T#1m30s`, `TIME#500ms`, `LT#2us1ns`) and exponent (`1.0E-3`), `_` as a digit separator. An untyped literal takes its type from
context (`si : SINT := 127`, `rsi := si + 1`), through a standard function too (`lr := SQRT(2.0)` is an `LREAL` root); a typed literal that does not fit (`INT#40000`) is rejected.

**Assignments and arguments are type-checked** (stores, initialisers, function arguments, block inputs). Only
IEC's safe widenings are implicit: up a signed chain, up an unsigned chain, up a bit-string chain, any integer into a real, `REAL`→
`LREAL`. Narrowing, `BOOL`↔number, `TIME`↔number and signed↔bit-string need the conversion the error names
(`write REAL_TO_INT(...)`).

**Standard function blocks.** `TON`, `TOF`, `TP`, `R_TRIG`, `F_TRIG`, `CTU`, `CTD`, `CTUD`, `SR` (set-dominant),
`RS` (reset-dominant), `RTC` and `SEMA`. A user `FUNCTION_BLOCK` of the same name shadows the built-in block. Each keeps
its inputs between calls, as a user block does: an input a call leaves out has the value the last call gave it
(`FALSE`, `0` or `T#0s` before any call gave one), so `t(IN := go, PT := T#2s);` then `t(IN := go);` still times
2 s. Timers: [Timers read the controller clock](#timers-read-the-controller-clock).

**Semaphore.** `SEMA` follows the [non-preemptive MATIEC block](https://github.com/beremiz/matiec/blob/master/lib/sema.txt).
`gate(CLAIM := take, RELEASE := drop, BUSY => occupied);` sets `occupied` on the claiming call. It stays
set until release. If both inputs are true, the claim wins. Each instance starts free. To distinguish two
requests in one scan, read the same instance's `BUSY` before claiming it. The result after a claim is true
even when it was already busy. This block does not suspend tasks or identify an owner.

**Synchronization.** The [public comparison of editions](https://stefanhenneken.net/2025/06/11/iec-61131-3-comparison-of-edition-3-and-edition-4/)
describes the names of the operations and assertions. The execution rules below are simulator choices.

`token.ACQUIRE()`, `token.TRY_ACQUIRE()` and `token.RELEASE()` use the same single permit as the
`SEMA` block pins. The functional forms are `SEMA_ACQUIRE(token)`, `SEMA_TRY_ACQUIRE(token)` and
`SEMA_RELEASE(token)`. Releasing an available permit leaves it available.

A `MUTEX` has a task owner and a count. Use `gate.LOCK()`, `gate.TRYLOCK()` and `gate.UNLOCK()`,
or `MUTEX_LOCK(gate)`, `MUTEX_TRYLOCK(gate)` and `MUTEX_UNLOCK(gate)`. Read `gate.OWNER` and
`gate.LOCK_COUNT` to inspect it. Task numbers start at 1 in declaration order. Zero means free. The
owner may lock repeatedly and must unlock once per lock. Unlocking without ownership faults the scan.

Tasks run to completion. A try operation returns a `BOOL` indicating success. An unsuccessful try leaves the
instance unchanged. A request that would block faults the scan so a waiting task cannot hang the simulation.
Both kinds of restart release all locks and permits, including retained instances.
See [synchronization tests](../src/plc/synchronization.test.ts).

**Development assertions.** Use `ASSERT(count >= 0);` or `ASSERT(IN := count >= 0);` as a statement.
The simulator always evaluates the condition. A false condition stops the scan with a fault at the call.
[Assertion tests](../src/plc/assertion.test.ts) check the fault location and behavior before and
after ST and PLCopen XML exchange.

**Typed counters.** `CTU_DINT`, `CTU_LINT`, `CTU_UDINT`, `CTU_ULINT` and the same four of `CTD` and `CTUD`: each is
its plain counter with `PV` and `CV` of the type it names, and the same inputs and outputs. The count stops at the
limits of that type, as the plain ones stop at an `INT`'s: a `CTU` at the greatest value, a `CTD` at 0, and a
`CTUD` at the greatest and the least (0 for an unsigned type). A 64-bit one counts exactly
([64-bit integers](#64-bit-integers)). The ladder catalogue lists them with the counters; the OPC UA server
publishes a `CV` in its own type and leaves a 64-bit one out, as it does a 64-bit variable.

**Edge-detecting inputs.** `VAR_INPUT Go : BOOL R_EDGE; END_VAR` in a `FUNCTION_BLOCK` (and `F_EDGE`): inside the
block `Go` is TRUE only on a call whose argument rose (fell) since the call before, as an `R_TRIG` (`F_TRIG`) of
its own on that input would say. The first call compares with FALSE. A call that leaves the input out sees no
edge, since the input keeps what the last call gave it. The [Rust compiler](../engine/plc-compiler/src/edge_inputs.rs)
lowers the qualifier to statements that track the previous argument. A METHOD of the block reads
the edge its body last worked out. A block that EXTENDS one with an edge input is refused by name: the edge is
worked out once at the head of the base's body, which a derived body replaces and may or may not run through
`SUPER^()`. The qualifier is refused anywhere but on a `BOOL` in `VAR_INPUT` of a function block. IEC text export keeps
it. PLCopen XML carries it in an `edge` entry in the variable’s `addData`. A reader that skips the entry sees a plain `BOOL`, so export warns.

**Standard functions.** `ABS`, `MIN`, `MAX`, `LIMIT`, `SEL`, `MUX`, the real math set
(`SQRT`/`LN`/`LOG`/`EXP`/`EXPT`/trig, each answering in its input's type: an `LREAL` in an `LREAL`), `TRUNC`, `SHL`/`SHR`/`ROL`/`ROR`, the `<src>_TO_<dst>` family,
the [BCD conversions](#bcd-the-standard-disagrees-with-itself), and the functional operators (`ADD`, `SUB`, `MUL`, `DIV`, `MOVE`, and the comparison
chains `GT`/`GE`/`EQ`/`LE`/`LT`/`NE`, `GT(a, b, c)` meaning `a > b AND b > c`). On a duration or a date they take the
operators' rules (`ADD(t, 5)` refused like `t + 5`; `DIV` truncates like `/`). `ADD` and `MUL` with three or more
inputs work step by step, as `a + b + c` does: an integer result wraps and a `REAL` one rounds after each step. A
formal call uses IEC's parameter names as MATIEC's library declares them (`LIMIT(MN := 0, IN := x, MX := 10)`,
`MID(IN := s, L := 3, P := 2)`, `IN1` through `INn`, `K` and `IN0` onwards for `MUX`), in any order.

**Named inputs of standard functions.** An omitted input takes its type's initial value on every call.
For example, `LIMIT(IN := x, MX := 9)` uses a lower limit of zero for an integer `x`. The checker derives the
type from the function signature and the supplied inputs. An omitted `SEL` selector is false. An omitted
string is empty. An extensible function includes every input through the highest one named and at least
its minimum number of inputs. For example, `MUL(IN1 := 2, IN3 := 5)` includes `IN2 := 0`. The engine limits
each call to 256 omitted inputs to bound memory use. A call must still identify the overload. For example,
`SHL(N := 1)` gives no bit width, and `SUB(IN1 := DT#2024-01-01-00:00:00)` could subtract a duration or another
timestamp. The checker rejects both. Array bounds functions require the array and dimension. Positional calls
require all inputs. STruC++ binds standard function arguments by position, so export warns when a named call
omits inputs or changes their order.

**String length.** `LEN_MAX(s)` reads the declared capacity of `s`, including a capacity on an array element,
structure field or function result. `LEN_CODE_UNIT(s)` counts occupied units. For `STRING` and `WSTRING` it
agrees with `LEN`. For `USTRING` it counts UTF-8 bytes while `LEN` counts Unicode characters. A `USTRING[10]`
containing `é😀` has capacity 10, uses 6 bytes and holds 2 characters. The engine uses `INT` for these two
length functions and `DINT` when a declared capacity or literal length exceeds 32767. The distinction follows
[Stefan Henneken's comparison of IEC editions 3 and 4](https://stefanhenneken.net/2025/06/11/iec-61131-3-comparison-of-edition-3-and-edition-4/).

**Strings and byte arrays.** The same comparison identifies the six conversion names. The calling conventions,
encodings, padding and error handling below are simulator choices. Each function takes one argument, positional
or named `IN`. Assign an encoded result directly to a one-dimensional `ARRAY OF BYTE`. A decoder reads an
array variable of that type and returns a string expression. Both directions use the actual extent, starting at
the declared lower bound, including through a `VAR_IN_OUT` parameter of type `ARRAY[*] OF BYTE`.

| Encode | Decode | Encoding |
|---|---|---|
| `STRING_TO_ARRAY_OF_BYTE` | `ARRAY_OF_BYTE_TO_STRING` | Latin-1, one byte per character |
| `WSTRING_TO_ARRAY_OF_BYTE` | `ARRAY_OF_BYTE_TO_WSTRING` | UTF-16 little-endian, even buffer size |
| `USTRING_TO_ARRAY_OF_BYTE` | `ARRAY_OF_BYTE_TO_USTRING` | UTF-8 |

`buf := USTRING_TO_ARRAY_OF_BYTE(USTRING#'é')` writes 195 and 169 into the first two elements of `buf`
and clears the rest. Exact fits need no terminator. No length prefix or byte-order mark is added. A decoder
removes trailing zero code units and preserves an encoded byte-order mark as text. Storing the resulting
string applies the destination's ordinary capacity limit. An undersized byte array, unrepresentable
character, odd UTF-16 buffer size, malformed encoding or embedded NUL faults the scan. An encoder checks
its input before writing any bytes. [Conversion tests](../src/plc/stringBytes.test.ts) check the expected
bytes and strings before and after ST and PLCopen XML exchange.

**Validation and conversion.** `IS_VALID` checks whether a `REAL` or `LREAL` is finite. `IS_VALID_BCD` takes
`BYTE`, `WORD`, `DWORD` or `LWORD`. Both functions take `IN` and return `BOOL`. Their signatures follow
[RuSTy's validation functions](https://github.com/PLC-lang/rusty/blob/master/libs/stdlib/iec61131-st/validation_functions.st).
The typed `TRUNC_` forms target every signed and unsigned integer width. `TRUNC_INT(-3.9)` returns −3,
and `REAL_TRUNC_INT` and `LREAL_TRUNC_INT` also specify the floating-point input type. A short conversion
such as `TO_INT(-3.9)` uses the checked input type and rounds to −4. Numeric `TO_` conversions take numeric
inputs. Other supported short forms target bit strings, `BOOL`, duration and calendar types, `CHAR`,
`WCHAR`, `STRING` and `WSTRING`. The matching fully typed conversion must exist.
[Library tests](../src/plc/libraryConversions.test.ts) check these operations and `SEMA` before and after
ST and PLCopen XML export and import.

**A formal `FUNCTION` call may leave inputs out**: `Scale(v := 5)` gives each omitted input its declared initial
value, or its type's, fresh each call. MATIEC agrees. STruC++ refuses an omitted input with no declared initial
value (known gap `omitted-input-no-initial`). A positional call gives every input (MATIEC also takes one that stops
short).

**Identifiers are case-insensitive**: names colliding only in case are duplicates, and the declared spelling is
what the watch table and tag bindings see.

### Generic functions

Choose **New → Generic function** in the PLC organizer or write a `FUNCTION` with a family name in
a parameter declaration. The [InBand example](../examples/plc/generic-functions.st) uses the same
function for a parcel count and a conveyor speed. A function can also return the inferred type.

```iecst
FUNCTION Twice : ANY_NUM
VAR_INPUT x : ANY_NUM; END_VAR
Twice := x + x;
END_FUNCTION

VAR pieces : INT; speed : REAL; END_VAR
pieces := Twice(21);
speed := Twice(1.25);
```

The family names follow the [public PLCopen overview of generic types](https://plcopen.org/system/files/downloads/plcopen_safety_part_1_version_2.10.pdf#page=24).
Using them to write user functions and choosing types at each call are OIP authoring rules.
The [family definitions](../src/plc/genericTypes.ts) include the simulator's Unicode character and string types.

- `ANY_NUM` covers integers and reals. Use `ANY_INT`, `ANY_SIGNED`, `ANY_UNSIGNED` or `ANY_REAL` for a narrower set.
  `ANY_BIT` includes `BOOL` and the bit strings. `ANY_MAGNITUDE` adds durations to the numeric types.
- `ANY_DURATION` covers durations and `ANY_DATE` covers calendar types. `ANY_CHARS` combines
  `ANY_CHAR` and `ANY_STRING`. `ANY_ELEMENTARY` covers every scalar.
- `ANY_DERIVED` preserves named structures, enumerations, arrays and subranges. A plain scalar alias
  resolves to its underlying type. `ANY` accepts both elementary and supported named types.
  Use `ARRAY[*] OF ANY_NUM` in a `VAR_IN_OUT` to infer the element type from the caller's array.
  A declared type with the same name as a family takes precedence.

Every occurrence of one family in a function shares a type, including the result and local variables.
Different families bind independently. At least one argument must establish each type. A named output
destination can supply it too. The result's destination and a `NULL` reference supply no type.
Ordinary widening rules apply to values. For example, an `INT` and a `DINT` select `DINT`, while a
bare `1` alongside a `UINT` can take the type `UINT`. Writable arguments and reference targets must
match exactly. Give a literal an explicit type such as `UINT#1` to fix its width.

The checker validates the body for each combination used by calls, including calls from LD, FBD and
SFC. A body can therefore have a type error that only appears when a particular type is used. One
concrete body per combination is shared by all callers. A program can produce up to 4096 such bodies.
The project retains the generic source. IEC text and PLCopen XML exports contain the concrete functions
and their calls, with unused templates omitted. For a standalone library with an explicit list of
types, use [specialize-st](cli.md#specializing-a-function-library).

### 64-bit integers

`LINT`, `ULINT` and `LWORD` are exact over their whole range: literals, arithmetic, comparisons, bit operations,
shifts, bit access (`w.63`), conversions, `CASE`, `FOR`, arrays, structures, function blocks and functions. A
JavaScript number loses integer precision beyond 2^53. WebAssembly bodies use `i64` and the JavaScript
host uses bigint for full-width values. [Integer tests](../src/plc/int64.test.ts) exercise the boundaries.

- **Literals.** A whole-number literal past 32 bits is a `LINT`, and a `ULINT` past 2^63 - 1. One past 2^64 - 1 is
  refused. `LINT#`, `ULINT#` and `LWORD#` typed literals and based literals (`16#FFFF_FFFF_FFFF_FFFF`) keep every
  digit. Numeric `CASE` labels and range endpoints retain all 64 bits, including values above 2^53.
  A negative label cannot match an unsigned selector by wrapping.
- **Overflow wraps** at 64 bits, as it does at every width. The least `LINT` divided by -1 wraps to itself.
- **Widening.** Each family gains its 64-bit member (`DINT` into `LINT`, `UDINT` into `ULINT`, `DWORD` into
  `LWORD`), and a 64-bit integer goes into a real without a conversion, rounding to the nearest value the real
  holds. Narrowing needs the conversion and keeps the low bits (`LINT_TO_DINT`).
- **Outside the engine a value is a number or its digits.** The watch table, `get`, a saved value and an agent's
  read give a 64-bit integer as a number while a number holds it exactly, and as its decimal digits in a string past
  2^53, so nothing meets a bigint (which JSON refuses). `BigInt(value)` is exact from either form, and a write takes
  either. The editor shows the digits unquoted. Watch writes and forces preserve exact values across the full
  range of the variable, including individual array elements. Send quoted decimal digits through agent tools and
  the live link outside ±9,007,199,254,740,991. A `STRING` of digits keeps its original text.
- **64-bit integer variables and long-word addresses stay local.** The scene and protocol clients
  carry numbers with limited integer precision. The program omits these points from its scene inputs,
  outputs and wirable tags. The local program API accepts exact decimal strings at an address such as
  `%IL0` and rejects unsafe numeric integer writes there. For a part, convert the value into a `DINT`
  that can hold it or an `LREAL` with the required precision, and wire that variable by name.

Three rules are this engine's own, where IEC asks for a conversion and so defines nothing (divergences 13 to 15).

MATIEC builds and agrees with every replayed case. STruC++ agrees with all but one, a `FOR` bound written as a
literal past 2^53 (known gap `for-bound-literal-past-2-53`; export warns).

### Timers read the controller clock

The engine keeps a controller clock in whole nanoseconds (MATIEC's resolution), moved on each scan by its `dt`,
rounded the way the tier-2 harness steps `__CURRENT_TIME`. `TON`,
`TOF` and `TP` follow IEC's bodies: the starting call notes the clock (`START_TIME`) and evaluates nothing else, so
`ET` is 0 on that scan, and later calls measure `CURRENT_TIME - START_TIME`. A `TON` with `PT := T#0.3s` at 0.1 s
fires on the fourth scan, and `TP`'s completion scan sets `Q := FALSE` and `ET := PT` together.

A timer called only on some scans (inside an `IF`, or behind `EN` on a rung) still measures all the elapsed time: a
`TON` started on scan 1 and next called on scan 4 of a 100 ms scan reads `ET = 300`. The ST cases ("a TON inside
an IF...", "a TOF and a TP inside an IF...") replay through MATIEC; the ladder case ("a timer with EN on the
rung...") is held in-process. In a `CONFIGURATION` each task reads the clock at its scans' release times, so a task
that sheds scans has its timers fall behind with it, as `shortestHeldIntervalSec` warns. `ET` is not truncated to
whole milliseconds (divergence 5).

**Real-time clock.** `RTC` samples its preset `PDT` (a `DT`) on each rising edge of `IN`. Its `CDT` output is
that preset plus elapsed controller time. Changing `PDT` while `IN` stays true affects only the next rising edge.
`Q` follows `IN` and indicates when `CDT` is valid. These pins and the edge rule follow
[PLCopen's public IEC material](https://www.plcopen.org/download_file/force/b4717647-794e-4574-a79a-68b4aea71e04/342/#page=40).
Like the [Beremiz RTC](https://github.com/beremiz/beremiz/blob/master/plcopen/Additional_Function_Blocks.xml),
the block shows the underlying clock when disabled. Here that clock starts at the Unix epoch and advances
only with simulation time. Both warm and cold restart reset it. A result outside the `DT` range faults the scan.

### Dates and times of day

`DATE`, `TIME_OF_DAY` (`TOD`) and `DATE_AND_TIME` (`DT`), with literals in both spellings (`D#2024-02-29` /
`DATE#...`, `TOD#23:59:59.5` / `TIME_OF_DAY#...`, `DT#2024-02-29-12:00:00` / `DATE_AND_TIME#...`): milliseconds from
1970-01-01 UTC or from midnight, and not numbers.

- **Arithmetic is IEC's table only**: `TOD` or `DT` ± `TIME`, and the difference of two `DATE`s, `TOD`s or `DT`s (a
  `TIME`), as operators and as the 2nd-edition functions (`ADD_TIME`, `SUB_TIME`, `MULTIME`, `DIVTIME`,
  `ADD_TOD_TIME`, `ADD_DT_TIME`, `SUB_TOD_TIME`, `SUB_DT_TIME`, `SUB_DATE_DATE`, `SUB_TOD_TOD`, `SUB_DT_DT`,
  `CONCAT_DATE_TOD`), plus the 3rd edition's `MUL_TIME`/`DIV_TIME`. Like MATIEC, it refuses the rest (`DATE + TIME`,
  `TIME + TOD`, a `DATE` compared with a `DT`), naming the spelling that works.
- **Conversions**: a `DT` splits into `DATE` and `TOD` (`DT_TO_DATE`, `DT_TO_TOD`, and the long names), and each
  converts to and from `STRING` as its literal. Conversion to or from a number is refused, this engine's rule: both
  reference compilers build one and disagree. On `D#2024-02-29`, `DT#2024-02-29-13:45:30` and `TOD#13:45:30` (MATIEC
  by its execute oracle, STruC++ 0.6.2 built and run):

  | | MATIEC | STruC++ |
  |---|---|---|
  | `DATE_TO_UDINT` | 1709164800 (seconds since 1970) | 19782 (days since 1970) |
  | `DT_TO_UDINT` | 1709214330 (seconds since 1970) | 1709214330000 ms, wrapped to 32 bits |
  | `TOD_TO_UDINT` | 49530 (seconds since midnight) | 49530000 (milliseconds) |

  MATIEC's `UDINT_TO_DATE` also keeps the time of day, a `DATE` that is not midnight. A `TIME` from a fixed instant
  is no way round it (`TIME_TO_DINT` is seconds on MATIEC, see `TIME` above, and milliseconds since 1970 overflow a
  `DINT` after 24 days). So the message says to keep the value in its type: compare a `DATE` or `TOD` with a literal
  of its kind, and subtract two `DT`s for a `TIME`; each builds and runs on STruC++. `SUB_TOD_TOD` and a `DATE`
  difference are not offered, since they fail on STruC++ (no `SUB_TOD_TOD` in its runtime; a `DATE` difference
  stays days, compared against nanoseconds), which only `--execute` shows.
- **Not reserved words.** Calendar names are recognised where a type is expected (a user type of the same name
  wins), so a variable may be called `dt`. MATIEC refuses that name, and export warns.
- **Range.** A `TOD` is 00:00:00 up to 24:00:00; a `DATE` or `DT` 1970-01-01 to 2106-02-07-06:28:15 (this engine's
  range: 32-bit unsigned seconds from 1970). A literal outside it, or naming no instant (`D#2023-02-29`,
  `TOD#24:00:00`, which MATIEC builds), is refused; a result outside it faults the scan (divergence 9).
- **Checked.** MATIEC replays the literal, operator, function, split, ordering and `*_TO_STRING` cases and agrees;
  STruC++ builds them all except `SUB(DATE, DATE)`, which it types as a `DATE` (known gap `sub-date-date`).
- **Current date.** The controller clock measures simulation time. A program that needs the current date must
  receive it as an input.

### Long durations and calendar values

`LTIME`, `LDATE`, `LTIME_OF_DAY` (`LTOD`) and `LDATE_AND_TIME` (`LDT`) hold signed 64-bit counts of
nanoseconds. A one-nanosecond difference survives storage, comparison and subtraction even on a modern date.

```iecst
VAR
  stamp : LDT := LDT#2024-02-29-00:00:00.000000001;
  later : LDT;
  elapsed : LTIME;
END_VAR
later := stamp + LT#2us1ns;
elapsed := later - stamp;
```

- **Durations.** `LT#` and `LTIME#` take `d`, `h`, `m`, `s`, `ms`, `us` and `ns`. Every component must
  represent whole nanoseconds. `T#` and `TIME#` still take units down to `ms`. `LTIME` supports addition,
  subtraction, multiplication and division by a number, including `ADD_LTIME`, `SUB_LTIME`, `MUL_LTIME` and
  `DIV_LTIME`. The engine truncates fractional nanoseconds after scaling, wraps duration overflow at 64 bits,
  and faults on division by zero. A literal outside the signed range fails to compile.
- **Calendar values.** `LD#2024-02-29` and `LDATE#2024-02-29` denote midnight UTC. `LTOD` counts from midnight
  to the last nanosecond of the day. `LDT` counts from 1970-01-01 UTC through 2262-04-11-23:47:16.854775807.
  A literal may use the full type name and up to nine fractional second digits. Add or subtract an `LTIME`
  from an `LTOD` or `LDT`, or subtract two values of one calendar type to obtain an `LTIME`. A calendar result
  outside its range faults the scan.
- **Components.** `CONCAT_DATE(year, month, day)` and `CONCAT_TOD(hour, minute, second, millisecond)` take
  integer components. `CONCAT_DT` takes all seven in that order. `CONCAT_LDATE`, `CONCAT_LTOD` and `CONCAT_LDT`
  use the same inputs. Add an `LTIME` for finer resolution. Invalid components fault the scan.
  `CONCAT_LDATE_LTOD` joins a date and a time of day. `LDT_TO_LDATE` and `LDT_TO_LTOD` split them again.
  `CONCAT_DATE_LTOD` joins a short `DATE` to an `LTOD` and preserves every nanosecond in the `LDT`.
  `DAY_OF_WEEK` reads a `DATE` and returns a `SINT` from 0 for Sunday to 6 for Saturday.
- **Conversions.** Convert durations explicitly between widths. For example, `TIME_TO_LTIME(T#2ms)` is
  `LT#2ms`, and `LTIME_TO_LINT(LT#2ms)` is `2000000`. Timer inputs still take `TIME`. Conversion to a short
  duration or calendar type can lose precision because it stores milliseconds in a floating-point value.
  `LTIME_TO_STRING`, `LDT_TO_STRING` and their counterparts preserve all digits as literals.
- **Exchange.** A watch value uses the [64-bit integer](#64-bit-integers) representation, and the editor
  formats it as a literal. These variables cannot connect directly to part I/O. PLCopen XML 2.01 carries
  the types by name, such as `<derived name="LTIME"/>`. The receiving tool must recognise those names.
  [Long time tests](../src/plc/longTime.test.ts) check exact values, faults and ST and PLCopen XML round trips.
  The external compiler checks above cover the short forms. Check the receiving tool's support for the
  long types and numeric component functions before exporting.

### Tasks and programs

A file can declare `PROGRAM`s and a `CONFIGURATION` that runs them.

- **`PROGRAM ... END_PROGRAM` is a POU.** A `CONFIGURATION` declares tasks and instances directly or inside
  one or more `RESOURCE` blocks. `PROGRAM Line1 WITH Fast : Merge;` runs one instance of `Merge` on `Fast`.
  Each instance has its own state. Tasks belong to a resource, so two resources may each have a task named
  `Fast`. The scheduler shows them as `LineA.Fast` and `LineB.Fast`. Resources share one clock, global
  namespace and set of instance names. A resource's `ON` type is descriptive.
- **Periodic tasks** run at their `INTERVAL` in simulation time. The simulator and project tests share the
  [scheduler](../src/plc/scanEngine.ts). Scans run in release order. Tasks released together run by
  `PRIORITY` (0 first), then declaration order. A scan takes no simulation time and runs without preemption.
- **Event tasks** such as `TASK Rising(SINGLE := Go, PRIORITY := 1);` run on a rising BOOL edge. The source
  may be a global, direct address or program output. This engine samples event-only tasks once per positive
  simulation step, after all periodic scans, in priority and declaration order. The initial sample is compared
  with FALSE. A pulse entirely between samples is missed. The task clock advances even while idle, so a timer
  measures the elapsed time between calls. Programs with no task run once at the end of each step.
- **Combined releases.** `TASK Check(SINGLE := Go, INTERVAL := T#20ms, PRIORITY := 1);` runs every 20 ms
  and on rising edges of `Go`. A step-end edge between deadlines adds a scan and leaves the periodic
  deadlines in place. At a deadline that coincides with the end of a step, the scheduler samples the edge
  during the periodic release and runs the task once. A manual `scan(dt)` runs one pass over the tasks,
  including each periodic task once. Use the scheduler to release tasks by elapsed time.
- **Function blocks on their own tasks.** `PROGRAM Line WITH Slow : Worker(counter WITH Fast, seen => total);`
  runs `Line.counter` on `Fast`. The block uses that task's clock and the instance stored in `Line`.
  The program on `Slow` can read `counter.n` without calling the block. Each task runs its programs first,
  then its associated blocks in declaration order. When tasks coincide, their priorities therefore determine
  which value the program reads. The block must be a local `VAR` of the program, require no `VAR_IN_OUT`
  arguments and have just one task in the same resource. Calling it in the program is an error.
  [Tests](../src/plc/taskBlock.test.ts) cover timing, shared storage and exchange.
- **Named connections** such as `PROGRAM Line1 WITH Fast : Merge(Enable := Go, Speed := 2, Done => Ready);`
  copy inputs immediately before that instance runs and outputs immediately after it. A later program may
  read `Line1.Done` in the same scan. An output may drive another instance's input. Each destination
  takes one source. A receiving subrange checks literals at compile time and incoming values before each
  copy. An out-of-range value faults the scan and leaves the destination unchanged.
  [Parcel check](../examples/plc/parcel-check.st) connects two programs and sets a per-instance threshold.
  Arrays, structures and enumerations require matching types. Arrays and structures
  are copied as values and cannot contain function-block instances. A named global or direct address can provide a trigger or
  carry a connection. The program pin provides the type of an undeclared address, checked against its width.
  PLCopen XML carries task triggers in `single` and keeps resource boundaries. Pin connections, `PROGRAM RETAIN`,
  block task assignments and non-default resource types use the project's `addData` entries. Use IEC text
  when exchanging these with a reader that ignores those entries.
- **In-out connections.** A `PROGRAM` with `VAR_IN_OUT amount : INT; END_VAR` requires a binding on
  every instance. Supply a writable global or one of its structure fields, optionally qualified by the
  resource that declares it. In `PROGRAM Line : Accumulate(amount := Cpu.stats.total);`, a write to
  `amount` immediately changes `stats.total`, even within the same scan. The global owns the initial
  value, retention and watch entry. The types must match, including string capacity, subranges and array
  bounds. Structures, fixed arrays and function-block instances can be shared this way. Array elements,
  nested fields, literals, expressions, direct addresses and another program's pins cannot supply a binding.
  [Connection tests](../src/plc/programInOut.test.ts) cover writes, addresses and exchange.
- **References and interfaces.** An in-out pin of type `REF_TO` or an interface type can share a whole
  global of the same type inside the controller. Rebinding the pin changes the global. These slots stay
  off the tag, watch and force surfaces and start empty on both warm and cold restarts, even under `RETAIN`.
  [Binding tests](../src/plc/programBinding.test.ts) cover fields, references, dispatch and restart.
- **Names.** An instance's variables are `Instance.Name` in the watch table, on tags and in `get`/`setInput`; globals
  keep bare names. Without a `CONFIGURATION`, the implicit program or a lone `PROGRAM` runs on the scene's scan time
  with bare names.
- **Code outside every POU, beside a `CONFIGURATION`** (an extension) holds the program's top-level variables: one
  namespace with the `VAR_GLOBAL`s, visible to every POU by bare name, its `VAR_INPUT` / `VAR_OUTPUT` scene inputs
  and outputs. Its statements run from the one instance that names no type, `PROGRAM Main WITH MainTask;`, and are
  refused when none does. Export writes that code as a `PROGRAM` of its own (`MainProgram`); its variables stay that
  PROGRAM's unless another POU names one, and then they go out as `VAR_GLOBAL`s reached through `VAR_EXTERNAL`.
- **`VAR_EXTERNAL` is checked**: the named `VAR_GLOBAL` must exist with the same type (capacity and subrange
  included), a `CONSTANT` global needs `VAR_EXTERNAL CONSTANT`, which makes the global read-only in that POU even if
  it is not. It declares no storage.

**Checked against MATIEC** (tiers 1 and 2): a two-rate controller, tasks due together running by `PRIORITY`, a
program with no task after the periodic ones, a slow task's timer advancing by its period. It also refuses what this
engine refuses: a `VAR_EXTERNAL` of the wrong type, a non-`CONSTANT` external of a `CONSTANT` global, a write
through `VAR_EXTERNAL CONSTANT`, an instance of a `FUNCTION_BLOCK`, a `TASK` with no `PRIORITY` or arguments out of
order, two instances with one name. Recorded on the cases:

- **MATIEC ignores `PRIORITY`** and runs instances in `PROGRAM`-line order; that case is withheld, and export warns
  when the lines are not in priority order.
- **Phase**: MATIEC releases every task at tick 0, this engine one period in. IEC fixes neither, so the tier-2
  harness numbers ticks from 1 ([oracleShape.ts](../src/plc/oracleShape.ts)).
- **MATIEC does not check a `WITH` task name** (gcc refuses the C it emits, but tier 1 stops at iec2c), so that
  rejects case is withheld.
- **`limit` is reserved in MATIEC's ST**, like `lt`, `step` and `pid`.

STruC++ 0.6.2 builds all of it except `VAR_EXTERNAL CONSTANT` (it demands an initial value) and a call on an
instance kept as a `VAR_GLOBAL` ("scalar globals only for now"), which export writes when top-level code shares
variables with another POU; MATIEC compiles and agrees with that export.

Program connections exclude computed expressions.

### Access paths and configured initial values

Put `VAR_ACCESS` and `VAR_CONFIG` after the program instances and resources in a configuration.
For example, this program starts with 41 and reports 42 through both names after the first scan.

```iecst
PROGRAM Worker
VAR n : INT; END_VAR
n := n + 1;
END_PROGRAM
CONFIGURATION Cell
  RESOURCE CPU ON PLC
    PROGRAM Line : Worker;
  END_RESOURCE
  VAR_ACCESS Count : CPU.Line.n : INT READ_ONLY; END_VAR
  VAR_CONFIG CPU.Line.n : INT := 41; END_VAR
END_CONFIGURATION
```

An access name shares the original variable's storage. The simulator defaults to read-only access.
`READ_WRITE` permits updates to writable storage. The named type and capacity must match the target.
For a named subrange, repeat the type name in both the access declaration and the initializer. Writes
through the alias must be exact integers within the declared range. A rejected write leaves the value unchanged.
Paths may include a resource, program instance, nested block, structure fields and constant array indices.

As a convenience, one access name can expose the scalar members of a structure or array. For example,
`PublicRow : CPU.Unit1.channels : Row READ_WRITE;` lets a client read `PublicRow[2].n` and write
`PublicRow[2].flags[-1]`. Each field or element is addressed separately. The alias has to match the
target type, including array bounds, and every member must be writable for `READ_WRITE`. An array
with more than 512 elements supports individual lookups without listing every element in the watch table.
Use separate scalar access declarations for readers that only support scalar paths.

An initializer can set individual values or supply an array or record. It applies after declaration defaults
and contributes to the cold-start state. Retained values take precedence on a warm restart.
A configuration can also complete an incomplete address separately for each instance.
PLCopen XML uses `accessVars` and `configVars`. [Tests](../src/plc/configurationPaths.test.ts) cover
restart, addressing, access direction and exchange.

**In a project**, event tasks, multiple resources, instance retention, block task assignments and named connections stay in the source
`CONFIGURATION`. A scene's program can also carry a periodic controller table
([core/controller.ts](../src/core/controller.ts)): tasks (name, `intervalMs`, `priority`) and instances (name,
PROGRAM `type`, `task`), stored beside the program like the scan time, through the project file, folder manifest,
scene file and collaboration room. The ST keeps the `PROGRAM`s and top-level code and no `CONFIGURATION`; the engine
appends the one the table stands for ([plc/controller.ts](../src/plc/controller.ts)), so one checker serves both and
a table's problems are reported as the controller's. With neither a table nor a `CONFIGURATION`, a single task at the scan time runs the
top-level code and each `PROGRAM`. Import .st turns a `CONFIGURATION` into the table when it can hold it; export
writes the table back as a `CONFIGURATION`.

### Located variables

**`name AT %IX100.0 : BOOL` binds a variable to an I/O point.** A part's PLC tag may be an address, as a device is
wired to a terminal, so the same program runs in the simulator and, exported as written, on a PLC with I/O there.

- **The address is the key on the tag surface.** `%I` is an input and `%Q` an output wherever declared, under its
  canonical address ([core/io/iecAddress.ts](../src/core/io/iecAddress.ts): upper case, bit size written, no leading
  zeros, so `%i100.0` and `%IX100.0` are one point). For an `AT` declaration the watch table keeps the name. An address is never
  qualified by an instance or scoped to a cell.
- **A direct operand needs no declaration.** For example, `%QX0.1 := %IX0.0;` copies an input bit to an
  output. An `AT` declaration in scope gives the point its type and storage. Otherwise this engine uses
  `BOOL`, `BYTE`, `WORD`, `DWORD` or `LWORD` by width and lists the canonical address in the watch table.
  Repeated uses share one point across POUs. To share a named point, declare it in `VAR_GLOBAL`.
  Direct `%I` operands are read-only, including for block outputs, in-out arguments and `REF`.
  ST and PLCopen XML preserve the operands without adding declarations.
- **Where:** a plain `VAR` in a `PROGRAM` (including code outside every POU) and `VAR_GLOBAL`, as IEC's grammar
  puts them. Refused: a located `VAR_INPUT`/`VAR_OUTPUT` (the address says the direction), and one in a
  `FUNCTION_BLOCK` or `FUNCTION` (instantiated many times; an address is one point).
- **Shapes.** `%I`/`%Q` use `X` (`byte.bit`, bit 0-7, the default), `B`, `W`, `D` or `L`. A bit holds `BOOL`,
  a byte holds `BYTE`, `SINT` or `USINT`, a word holds `INT`, `UINT` or `WORD` and a double word holds `DINT`,
  `UDINT`, `DWORD` or `REAL`. Long words hold `LINT`, `ULINT`, `LWORD` or `LREAL` and stay local. Deeper hierarchies
  (`%IX1.2.3`) are refused by name: OpenPLC's and MATIEC's runtimes use two levels.
- **One point, one variable.** Two variables at one address are refused (as both compilers do), and so is a
  `PROGRAM` with located variables run as more than one instance, which would make scan order decide the output
  (this engine's rule).
- **Memory (`%M`)** follows the same rules for shapes, types and declarations. Code and the local program API
  can access it by address. It stays off scene wiring. **Two memory variables sharing bytes are refused**,
  for example `%MW0` and `%MX1.2`. Here `%MWn` starts at byte 2n, `%MDn` at 4n and `%MLn` at 8n.
  Two bits of one byte are separate places. IEC leaves overlap to the implementation.
- **Incomplete addresses** such as `AT %I*` or `AT %Q*` can be completed in `VAR_CONFIG`. Without such a binding,
  the scene connects by name. A full address on a struct field declaration is refused.

**Checked against both compilers.** MATIEC compiles and agrees on the located declarations in the oracle suite, and both refuse what this engine
refuses: a located `VAR_INPUT`, one in a function block, a type that does not fit the address, two variables at one
address. Also: MATIEC refuses a `VAR` block mixing located and ordinary variables, STruC++ takes it, so this engine
does and export warns (permissiveness 4); an initial value on a located variable and a memory address compile in
both; the tier-2 harness backs each address with storage in `LOCATED_VARIABLES.h`
([oracleShape.ts](../src/plc/oracleShape.ts)).

### Not supported

| Area | Missing |
|------|---------|
| Declarations | Saving live memory to disk or transferring it between incompatible layouts. A warm download requires a [compatible edit](plc-typed-storage.md#apply-plc-changes). |
| Configuration | A program in-out connection requires a matching writable global or global field. Grouped access aliases expose individual leaves. See [Tasks and programs](#tasks-and-programs). |
| Statements | Using an FB call as an expression. Call the instance and read its named outputs. |
| Library | Reading the host wall clock. The simulator clock advances with simulation time. |
| References | Program reference and interface pins require a permanent in-out binding. A temporary cannot escape its call. |
| Concurrent execution | Preemption, waiting queues and blocking a task until another task releases a lock. |
| Vendor extensions | `PROPERTY`, `VAR_INST`, `REFERENCE TO` / `REF=` / `__ISVALIDREF`, `POINTER TO`, `THIS^`, `AND_THEN`, `OR_ELSE` and `STRUCT EXTENDS`: refused by name, each message naming the IEC form (same section) |

## Deliberate divergences

Each is exercised by a corpus case carrying a `divergence` note.

1. **Signed/unsigned same-width ties resolve to the unsigned type**, in either operand order. IEC does not define
   mixing them; this keeps the result deterministic. (Arithmetic on `ANY_BIT` is rejected, so this is the only tie.)
2. **An out-of-range `MUX` selector yields 0.** IEC calls it an error.
3. **`F_TRIG` does not pulse at startup.** The literal IEC body fires when `CLK` starts false; we suppress it. Only
   scan 1 can differ, and the companion case starting `CLK` high is replayed externally, so the oracle checks that
   bound.
4. **`REAL` division by zero yields IEEE ±Infinity**, matching PLC float hardware, which flags but does not fault.
   Integer division and `MOD` by zero fault the scan, this engine's choice: stopping shows the mistake instead of
   letting a made-up value drive the scene. A fault stops the program; the others are a subscript outside its
   dimension, a loop that does not end within the scan (the watchdog), a store outside a subrange, dereferencing
   `NULL` or calling through an interface that holds nothing, method calls nested deeper than 64, and a calendar
   value out of range. Failed assertions and synchronization errors also stop the scan. The PLC panel shows
   each [fault](../src/plc/faults.ts) on its instruction.
5. **A timer's `ET` is not truncated to whole milliseconds.** `TIME` has ms resolution on real hardware; this clock
   counts whole nanoseconds of sim time (MATIEC's `__CURRENT_TIME` resolution), and a step is rarely whole
   milliseconds (60 Hz is 16.67 ms). A timer reaches `PT` on the scan whose clock is at least `PT` past its start.
6. **An out-of-range length or position in the string library clamps.** IEC calls it an error; faulting a scan over
   a short string is not behaviour a controller survives.
7. **`REAL_TO_STRING` and `TIME_TO_STRING` formats are ours.** IEC fixes neither. A `REAL` prints its shortest
   round-trip form; a `TIME` an IEC literal (`T#1s500ms`) that reads back through `STRING_TO_TIME`. The value is
   portable, the spelling is not: don't parse it on the target.
8. **A `FOR` loop snapshots its bound at entry; other implementations re-read it.** `FOR i := 1 TO n DO n := 10; ...
   END_FOR;` runs 3 times here and 10 there: MATIEC's C tests `if (I <= N)` inside the loop, and RuSTy's lowering
   tests the user-written bound. IEC constrains `FOR` to a count "determined in advance", but no edition text
   reachable here says when the final value is evaluated, so this is the engine's own rule. Both compilers lower to a
   C/LLVM-style loop, where re-reading is the easy path, so their agreement is weak evidence. The snapshot makes the
   count knowable at entry, which is what `FOR` is for (`WHILE` re-tests), and a body that grows its bound would
   otherwise run up to the loop cap in one scan. **Export warns** about such a loop: a body that rewrites its own
   bound is non-portable.
9. **A calendar result outside its type's range faults the scan**: a `TOD` past midnight, a `DATE` or `DT` before
   1970 or past 2106. MATIEC neither wraps nor checks (past 86400 seconds its `TOD_TO_STRING` prints `TOD#ERROR`);
   this engine stops, as for a subscript or subrange (12).
10. **A calendar value's text is ours past the whole second.** `DATE_TO_STRING` and friends print the literal
    (`D#2024-02-29`, `TOD#07:05:09`) as MATIEC does (replayed); a fraction prints as three places of milliseconds
    (`TOD#07:05:09.500`), where MATIEC prints six. `STRING_TO_DATE` of text that is no date is 1970-01-01.
11. **BOOL `AND` and `OR` evaluate both operands.** IEC leaves evaluation order open; MATIEC (OpenPLC's 2nd-edition
    compiler) short-circuits with C `&&`, so `(d <> 0) AND (100 / d > 1)` with `d = 0` is FALSE there and faults
    here. The engine takes the side that surfaces a non-portable program: eager against a short-circuiting target
    faults on a program the target runs (visible, and a nested `IF` runs on both), while short-circuit against an
    eager target would hide a fault until the PLC. Case: "both operands of a BOOL AND are evaluated...".
12. **A subscript outside its dimension, or a store outside a subrange, faults the scan**, naming the value and range
    (`250 is outside Percent (0..100)`). IEC requires a subscript in range but says nothing of what a runtime does
    otherwise; MATIEC checks neither and reads past the array, which hides the bug until much later. The
    read and the subrange store are corpus cases. The [PLC tests](../src/plc/plc.test.ts) check the
    out-of-range write in-process because it is undefined behaviour in C.
13. **An operation whose result is a 64-bit integer converts both operands to that type first.** IEC does not
    define an operation across the signed and unsigned families. The result type is the wider one (rule 1 for a
    tie), and at 64 bits there is nothing wider to work in, so each operand is reinterpreted as the result type and
    the operation is that type's: a `ULINT` divided by a `DINT` of -1 divides by 2^64 - 1. This is what C does.
    Sums and products are the same either way; only `/` and `MOD` can tell.
14. **Two whole numbers compare by their values, whatever their types.** A `LINT` of -1 is less than a `ULINT` of
    2^64 - 1, though the two are the same 64 bits. A 64-bit integer beside a `REAL`, an `LREAL` or a `TIME` is
    converted to a number first, so it compares as the nearest value a double holds.
15. **A `FOR` over a 64-bit counter counts in the counter's own type.** Its bounds are converted to that type and
    its step to a `LINT`, and the loop also ends where the next value would leave the type's range. A narrower
    counter counts on in wider numbers and wraps only what it stores; at 64 bits there is nothing wider. A narrower
    counter with a 64-bit bound is refused when the program is checked.
16. **An `LWORD` shifted by 64 or more is 0**, as a narrower bit string shifted by its whole width is. MATIEC
    writes a C shift, which is undefined at the full width of a 64-bit value (built for x86 it leaves the word
    unchanged), so that case is withheld from it.
17. **Where a counter stops is this engine's rule.** A `CTU` counts up to the greatest value its type holds, a
    `CTD` counts down to 0, and a `CTUD` counts up to the greatest value and down to the least (0 for an unsigned
    type). The typed counters follow the same rule at their own type's limits. Implementations differ here:
    MATIEC's library `CTUD` counts up only while `CV` is below `PV` and down only while it is above 0. The corpus
    cases stay in the range where both agree, so a program that counts past `PV`, or below 0, should not assume a
    target does the same.
18. **A `STRING` holds any character.** An IEC `STRING` is single-byte and a `WSTRING` double-byte. Here both hold
    UTF-16 code units, so a `STRING` keeps text a single-byte target would not, and `WSTRING_TO_STRING` and
    `STRING_TO_WSTRING` copy the text unchanged. A program that puts a character past one byte in a `STRING` should
    not assume a target keeps it; write such text in a `WSTRING`. Case: "WSTRING_TO_STRING and STRING_TO_WSTRING
    carry the text across".

## Known permissiveness

Five things the engine accepts that a strict IEC compiler rejects, listed because a permissiveness is the same
portability failure as a divergence, pointed the other way.

1. **A POU reads a `VAR_GLOBAL` directly**, where IEC requires `VAR_EXTERNAL`. The semantics are the same, but a block
   that writes a global without the declaration will not build on the target. `VAR_EXTERNAL` is accepted and
   checked, and export names each POU that leaves one out.
2. **A variable may be named after a standard function** (`ADD`, `SUB`, `MUL`, `DIV`, `GT`, `GE`, `EQ`, `LE`, `LT`,
   `NE`). IEC does not reserve them, but they are Instruction List operators, and a compiler sharing one lexer
   between IL and ST (MATIEC) refuses `VAR_OUTPUT lt : BOOL;`. Export warns. (`AND`/`OR`/`XOR`/`NOT`/`MOD` are ST
   operators, so this engine rejects them as identifiers.) The SFC keywords (`STEP`, `TRANSITION`, `ACTION`, ...)
   are the same case: MATIEC refuses `step : INT`, and export warns.
3. **A variable may be spelled like a declared type, block or function** (`pkg : Pkg`); nothing here confuses the
   two. MATIEC's lexer reads the type's token, so `VAR_OUTPUT pkg : Pkg;` does not declare ("unknown error in output
   variable(s) declaration"). Export warns.
4. **A `VAR` block may mix located and ordinary variables** (`VAR Eye AT %IX0.0 : BOOL; Seen : BOOL; END_VAR`).
   STruC++ builds it; IEC's grammar and MATIEC give located declarations a block of their own ("invalid located
   variable declaration"). Export warns, naming the located variable.
5. **Tolerated input forms, which the export rewrites.** Code written elsewhere uses forms strict IEC lacks. The
   policy is *read the tolerated form, write what every compiler accepts*; each form is read by a rule of this
   engine's own:
   - no `;` after `END_IF`, `END_CASE`, `END_FOR`, `END_WHILE`, `END_REPEAT`, or after a `TYPE` block's last
     declaration (a struct, an enumeration, an alias or a subrange straight before `END_TYPE`);
   - an enumeration member written `Mode.Idle` (IEC's `Mode#Idle`; where a variable is called `Mode`,
     `Mode.Idle` is that variable's member);
   - an argument named and given nothing, `Q => ,` / `IN := ,` (as if absent);
   - an interface base in the `__SYSTEM` namespace (`EXTENDS __SYSTEM.<name>`, a runtime's root interface no program
     declares) and `PUBLIC` / `ABSTRACT` on an interface's methods;
   - `AT %I*` / `%Q*` (see "Located variables"), written plain on export;
   - in files without `NAMESPACE` or `USING`, a library prefix on a type (`JsonLib.Parser`,
     `EXTENDS MyLib.Base`). The parser looks up the unqualified name. Programs that declare or import
     namespaces resolve qualified names in those scopes;
   - `VAR PERSISTENT` (retention, exported as `RETAIN`), a STRING capacity written as a constant
     expression or in parentheses (`STRING(80)` exports as `STRING[80]`), and an inline enumeration
     (`m : (Idle, Run)`, which MATIEC parses but cannot generate). Calling a method on a block call
     (`fb(a := 3).Get()`) is rejected.
   - An enumeration with a base type (`(Idle, Run) UINT`). The engine stores values as INT and
     rejects those outside its range. Export omits the base type.

   Both exports use [`canonicalSyntax`](../src/plc/exchange/exportText.ts) to normalize input.
   The “tolerated input forms” corpus compares the normalized cases with expected results
   from the open-source compilers.

`VAR s : STRING[16]` is not a permissiveness: it is the standard's spelling (see
[Editions](#editions-matiec-and-struc)).

## Getting a program out

[src/plc/exchange/export.ts](../src/plc/exchange/export.ts) has two targets, because there is no universal one:

| Target | What it is | Who takes it |
|--------|------------|--------------|
| `iec-text` (`.st`) | a spec-legal IEC source file | MATIEC / STruC++ / RuSTy, and any vendor's ST editor as paste |
| `plcopen-xml` (`.xml`) | PLCopen TC6 interchange XML | IEC toolchains that import PLCopen XML |

For a program with no `CONFIGURATION` (it runs on the scene's scan time), both targets generate the
`CONFIGURATION`/`RESOURCE`/`TASK` layer, so one body can be wrapped for several targets. A file with its own
`CONFIGURATION` crosses as written, except that a file-level `VAR_GLOBAL` moves onto the `CONFIGURATION`, where IEC
puts it. `iec-text` otherwise rewrites nothing beyond `canonicalSyntax`'s strict-form pass
([Known permissiveness](#known-permissiveness) item 5).

- **The exporter is what the oracle verifies**: `scripts/oracle-matiec.mjs` renders the corpus through
  `renderIecText`, the function the Export button calls, so CI compiles the artifact users receive.
- **A program that does not compile is refused.**
- **Independent checks** use MATIEC for `.st` and the PLCopen TC6 schema for XML
  (`npm run st-oracle:xml`, pinned to a Beremiz commit). The namespace
  is the published schema's, `tc6_0201`. The schema holds element order (`resource` before the globals) and that
  standard function-block instances are derived types. The check covers the exportable corpus and all accepted
  examples in the published report. It uses .NET on Windows and `xmllint` in CI.
- **The syntactic pass respects comments**: the POU peeler skips trivia by the lexer's rules, and the corpus carries
  a commented case.

What a target may not carry comes back in `warnings`, never dropped silently: a POU using a `VAR_GLOBAL` without
`VAR_EXTERNAL` (named, with the globals), `PROGRAM` lines out of priority order, subrange bounds (not every runtime
enforces them), a name colliding with an IL operator, instances in arrays or struct fields, interface variables
(which do not build for OpenPLC), a `VAR` block mixing located and ordinary variables, a `FOR` loop writing its own
bound, a standard function's arguments out of order, and a variable named after an SFC keyword or `dt`.

### Importing into the OpenPLC editor

OpenPLC imports the file into its own project model and regenerates ST before compiling.
[`npm run st-oracle:openplc`](../scripts/oracle-openplc.mjs) runs the reader, transpiler and build
from a pinned commit. It checks both PLCopen XML import and project folders with `.st` and `.dt`
files, then compares the results to the expected values. The check runs natively on Windows.

The export writes ST bodies in `xhtml:p`, as OpenPLC and a current Beremiz do; OpenPLC reads no other element, and
an equally valid `<xhtml xmlns="…xhtml">` arrives empty without warning. The editor's other limits are recorded in
the script with their diagnosis:

- its XML reader takes a starting value only from `<simpleValue>` (so `[1, 2, 3]` and `(x := 1)` start at zero) and
  instances only from inside a `<task>` (a task-less instance never runs).
- the XML reader drops the `CONSTANT` qualifier. When constant and mutable locals occupy separate
  `<localVars>` groups, it drops both groups. The oracle compares declarations after import, even
  when a scan would give the same numbers.
- The POU reader expects each declaration on its own line below `VAR`. It drops a section such
  as `VAR a : INT; END_VAR` and rejects a one-line struct type. Use separate lines in the source
  before exporting a project folder.
- a plain alias type (`TYPE Count : INT; END_TYPE`) has no place in its model, and the XML reader throws on one.

Each loses data silently and is OpenPLC's to fix; the gate shows when they are. Our own importer reads the text of
whatever element holds the code, and the import oracle checks every body arrives from a project OpenPLC's editor
wrote.

## Getting a program in

[src/plc/exchange/importText.ts](../src/plc/exchange/importText.ts) (`Import .st` in the ST editor) is the exporter run backwards,
sharing its trivia mask so a keyword inside a comment is never mistaken for the real one:

| The file has | What happens |
|---|---|
| one `PROGRAM`, one periodic task and one instance with no connections or retention | the wrapper is removed and the program runs under bare names |
| its `TASK (INTERVAL := T#40ms)` | **adopted** as the editor's scan time; it is the cycle the author designed against |
| its `VAR_GLOBAL` on the configuration | hoisted to the top of the file |
| more than one `PROGRAM`, task, instance or `RESOURCE`, or an event task, wired instance or `PROGRAM RETAIN` | **kept as written** with the `CONFIGURATION` |
| `AT %IX0.0` / `AT %QW4` | **kept as written**: the scene binds the variable by its address |
| `AT %MW0` / `AT %MX0.0` | **kept as written**: memory the program keeps |
| `AT %I*`, `RETAIN` | **named in `notes`** |

Review the import notes for unsupported constructs and changes to the program.

**The round trip**: every corpus case is exported and imported again and must come back text for text with no notes
([importText.test.ts](../src/plc/exchange/importText.test.ts)); a file this editor wrote imports as a no-op.

**PLCopen XML** ([src/plc/exchange/importXml.ts](../src/plc/exchange/importXml.ts)), the format many IEC tools export: each `<pou>`
becomes a block, `<dataType>`s `TYPE` declarations, the configuration's `<globalVars>` a `VAR_GLOBAL` block; a
single program's task interval becomes the scan time, while a controller's programs keep their names and its tasks
and `<pouInstance>`s become a `CONFIGURATION`. Blocks are composed by `flattenDocument`
([document.ts](../src/plc/document.ts)), the one place a program is put together. The XML reader is hand-written,
like the ST lexer, so this layer has no runtime dependency.

**Order cannot survive**: PLCopen keeps data types and POUs in separate containers, so a `TYPE` between two blocks
loses its position (a forced loss, like the `VAR_GLOBAL` hoist). **The wrong file is refused**: XML that does not
parse, or has no `<project>` root, throws. The importer reads [LD](ladder.md) and
[SFC and FBD](plc-diagrams.md) bodies as editable diagrams. It leaves out an unsupported graph or an IL body
and reports the reason in a note. Tolerated input forms come in as written
([Known permissiveness](#known-permissiveness) item 5).

### The import direction has its own oracle

`npm run st-oracle:import` ([scripts/oracle-import.mjs](../scripts/oracle-import.mjs)) feeds both importers files
nobody here wrote, from commit-pinned upstreams: Beremiz's PLCopen projects (ladder and FBD bodies, an older
`tc6.xsd` namespace, vendor extensions), MATIEC's `AnnexF/*_st.txt`, the worked examples in IEC 61131-3, and a
project OpenPLC's editor wrote (ST in `<xhtml:p>`). Compiling here is not required, since real files use more than
the subset (`ANY`-typed overloads, MATIEC's `{...}` pragmas). **The gate is silence**: every POU and data type a file
declares must reach the program or the notes, and a POU reaching the program must bring its body. Exempt by
construction: the loaded program POU, which this subset leaves implicit, and an instance such as
`PROGRAM G : GRAVEL` inside a `CONFIGURATION`, which is not a declaration.

## Related

- [src/plc/DEVICE-IO.md](../src/plc/DEVICE-IO.md) - the I/O bus, how scene tags bind to program
  variables ([Which variables cross](../src/plc/DEVICE-IO.md#which-variables-cross-declared-io-and-the-programs-own-tags-by-wiring)),
  and the links to a real PLC.
