# PLC typed storage - a controller's memory as one typed arena

> Every program runs on the `typed` engine. The AST walker is the reference it is tested against, and runs no
> program a person runs.
> Related: [typed/](../src/plc/typed/) (layout, arena, POU, blocks, compiler), [scanCodegen.ts](../src/plc/scanCodegen.ts)
> (the generator), [compile.ts](../src/plc/compile.ts) (`compile`), [walker.ts](../src/plc/walker.ts) (the walker), [pou.ts](../src/plc/pou.ts)
> (the `Pou` interface both engines implement), [scanEngineOracle.ts](../src/plc/scanEngineOracle.ts) (the oracle).

## Why

A real controller's memory is a fixed, typed tag image: every tag at an offset decided when the program is built, a
DINT four bytes that cannot hold anything but a DINT. Values stored as JS records keep their declared form only by a
rule: every writer coerces on the way in, and generated code trusts the rule (it reads a BOOL without `bool()`, and
stores a DINT read into a DINT without a coercion). A typed arena makes it a property. An `Int32Array` slot cannot hold
3.7, 2^40 or `true`, and a `Float32Array` slot is single precision by construction.

It also gives a controller's state as one buffer (cheap to copy, transfer, compare), and the shape a native port or a
WASM backend would read and write directly.

The arena is also faster than the same generated code over JS records, because typed views skip boxing and
the generator leaves out coercions a type already proves. `npm run bench-sim` measures it on a real line (the
fingerprint must not move), and [scanSpeed.test.ts](../src/plc/scanSpeed.test.ts) holds floors for the
typed:walker ratio.

## The engines

| engine | storage | role |
|---|---|---|
| `typed` | the arena | every program (`compile`) |
| `walker` | JS records (`buildPou`) | the reference, for the tests and for telling an engine fault from a program's |

**The walker stays on JS records on purpose.** The danger particular to an arena is silent corruption: a wrong offset
or a wrong stride writes a neighbour, and nothing throws. If both engines read one layout, a layout bug corrupts both
alike and the oracle sees nothing. Kept on records, the walker is an independent implementation, so the oracle turns a
layout bug into a difference on the first scan that touches it.

- Both engines implement `Pou` ([pou.ts](../src/plc/pou.ts)); the program builders (`implicitProgram`,
  `configuredProgram`) speak only to a `Pou`, so they are shared.
- **Nothing falls back on the walker.** A construct the emitter cannot write refuses the whole program
  (`TypedUnsupported`, which names the construct), never runs part of it, and `compile` throws it. The program worker
  compiles on the typed engine as Play does, so the Problems panel shows the refusal as the program's error before
  Play. A program that ran slowly on another engine, with one line in the console, hid the gap in the emitter. The
  oracle reports a refusal as a difference, so no program of the tests is refused.
- **What loads the walker.** The specs, the oracle, `bench-sim --engine walker`, and the sim worker when the page
  asks with `?plcengine=walker` (it is fetched then). `setScanEngine` (walker.ts) hands `compile` the walker's
  builder. [walkerUse.test.ts](../src/plc/walkerUse.test.ts) holds the list.
- **What the walker is for, beside the external compilers.** MATIEC and STruC++ are held to every variable of
  every corpus case they can build (`npm run st-oracle -- --execute`), and they are the check on what the language
  means: where both engines share a wrong reading of the standard, only they differ. The walker is the check on the
  emitter's mechanics (an address, a width, a sign, a copy made the wrong way) for what no compiler here runs: object
  orientation, arrays of block instances, scan faults, the rules that are this engine's own, forced values, a
  restart, writes between scans, and the random programs of the fuzz.

## WebAssembly bodies

The typed engine writes each body (a program, a function block, a function, a method) as a WebAssembly module, straight
from the checked program ([scanWasm.ts](../src/plc/scanWasm.ts), with its calls in
[scanWasmCalls.ts](../src/plc/scanWasmCalls.ts)). The arena is the module's memory, so a load or a store is one
instruction at an address worked out when the body is written.

- **Why.** A browser runs WebAssembly at close to full speed from the first call. Generated JavaScript starts in the
  interpreter and takes seconds of scanning to be optimised, which showed as slow first seconds of every run of a
  large program. On a 2.4 MB program the scans measured about twice as fast once warm and three to four times as fast
  in the first second, in three browser engines.
- **One module per body.** A user block's body is called through a table the bodies of one program share
  (`publishWasmBody`), with no JavaScript between caller and callee. Everything else a body needs from the host is
  an import: the motion kernel, the builtin functions, faults, methods, texts. Real arithmetic and the conversions
  between numbers are written as instructions instead, and the math set is imported with nothing between
  ([scanWasmMath.ts](../src/plc/scanWasmMath.ts)), since a call of a helper costs ten times the arithmetic around it.
  A long statement list is split into
  functions of a few kilobytes, and a statement's temporaries go back to a pool when it ends, since a function with
  thousands of locals is slow to compile.
- **The clock goes by a global.** A scan's clock is a whole number of nanoseconds, past 2^31 after two seconds. A
  body reads it from a global of the program as it starts, which the host sets before it enters the body
  (`Link.clock`). It was once an argument of that call, and on one phone, about 100 s into a run of the demo, bodies
  began to receive another number: a one-second timer fired at once and later ones never finished. The walker,
  handed the same clock by the same code, kept time. No test here can reproduce that, so the clock does not cross
  as an argument.
- **The standard blocks are written in the body.** The timers, the edges, the counters and the bistables are
  instructions over the block's record (`timerBlock`, and [scanWasmBlocks.ts](../src/plc/scanWasmBlocks.ts)), with no
  call to the host. As a call a counter measured about 50 ns and an edge about 17, against 3 for a timer in the body.
  The motion kernel is an import.
- **Numbers.** A BOOL and an integer up to 32 bits is an i32, a REAL, an LREAL and the time types an f64. A sum, a
  difference or a product of integers is one i32 instruction, held to the type's width after, which gives what the
  walker's wrap gives. The walker passes every integer result through `fits` (pou.ts), a hook for reporting one
  that did not fit, which reports nothing. A body writes the test and the call for it only when `FITS_REPORTS` says
  it does: written after every operation they made a body of 20,000 statements twelve times slower, with the cost
  of a statement rising with the size of the body past about 4,000 statements.
- **64-bit integers.** A LINT, a ULINT and an LWORD are an i64, and their arithmetic is the i64's own, which wraps
  as the walker wraps its bigints. The emitter tracks whether the bits are read signed (LINT) or unsigned (ULINT,
  LWORD), which decides a division, a comparison, a conversion to a real and an array bound check. Two cases need
  more than one instruction: the least LINT divided by -1 (the instruction traps, so the quotient is written as a
  negation), and a signed value compared with an unsigned one (a negative number is below every unsigned one, and
  the rest compare unsigned). A helper the body imports sees an i64 as a bigint, so a builtin function is handed
  the same values on both engines. docs/st-conformance.md, "64-bit integers".
- **Texts stay with the host.** A STRING place is read and written in the arena. A text a call answers is kept by the
  host and handed on by its place in that list, and given back when it is read.
- **Nothing is evaluated as JavaScript.** A program's names and literals are data the module is handed (a table of
  constants its imports read by index), never source text, so program text from a shared room cannot become code
  outside its module. An initial value that is not a literal is a small module of its own.
- **What a body imports is in [scanCodegen.ts](../src/plc/scanCodegen.ts)**, with the types the emitter and the
  typed POUs share.

## The arena

One `ArrayBuffer` per compiled program, sized when it is compiled (a program's shape never changes after; an edit is a
new compile, and values cross by name). Ten views over it: `I8 U8 I16 U16 I32 U32 F32 F64 I64 U64`. Addresses are byte
addresses, and an access is `I32[(addr) >> 2]`. **The first 8 bytes are a guard no place occupies**, so an address that
lost its base reads and writes the guard, not a variable. Without the guard, with the globals at address 0, a bug of
exactly that kind, planted on purpose, passes silently.

| declared type | view | size / align |
|---|---|---|
| BOOL | U8, 0 or 1 | 1 |
| SINT | I8 | 1 |
| USINT, BYTE | U8 | 1 |
| INT, enumerations (an INT at run time) | I16 | 2 |
| UINT, WORD | U16 | 2 |
| DINT | I32 | 4 |
| UDINT, DWORD | U32 | 4 |
| REAL | F32 | 4 |
| LREAL, TIME, DATE, TOD, DT | F64 | 8 |
| LINT | I64, a bigint | 8 |
| ULINT, LWORD | U64, a bigint | 8 |
| STRING[n] | U16: the length, then n UTF-16 code units | 2 + 2n, align 2 |

- **Strings live in the arena.** A side table of JS strings would read faster, but an aggregate holding a string would
  span two address spaces, and a copy, a clear and a field address would each need both. In the arena a STRING is its
  length (the U16 at its address) and its code units (the one at `+2+2i`). A STRING place stored into another
  (`a := b`, a block's VAR_IN_OUT and outputs) is copied there unit for unit (`strCopy`), with no JS string built.
  Any other read builds the text (`strAt`). A WSTRING is laid out, copied and read the same way: the two differ
  only in the checker, which keeps them apart.
- **BOOL is a byte**, read `!== 0` and written `? 1 : 0` in generated code. Every surface outside the scan (watch,
  memory, get, ports) answers `true` / `false`, as `TagValue` promises.
- **A 64-bit integer leaves the arena as a number or its digits.** `Arena.load` and the watch table answer a number
  while a number holds the value exactly, and its decimal digits in a string past 2^53 (`TagValue`, types.ts), so no
  surface hands out a bigint. `Arena.raw` answers the bigint, for the engine's own use. A port over one has no
  `cell`: no number view holds it.
- **The coercions do not disappear.** An integer view stores modulo its width, but IEC narrows a REAL by
  round-half-even, and refuses a value that does not fit: the store rules ([pou.ts](../src/plc/pou.ts)
  `coerceScalar`, `fits`) still run before a value reaches a slot. What the arena removes is the possibility of a slot
  holding something its type cannot, which is what lets the generator leave out every coercion a type already proves.

## Layout

Computed once per definition ([typed/layout.ts](../src/plc/typed/layout.ts)), from the checked program:

- **A struct**: its fields in declaration order, each at the next offset aligned to its own alignment; the struct's
  alignment is its largest field's, and its size is rounded up to it (so an array of them strides cleanly).
- **An array**: elements contiguous, row-major, stride = the element's size. Multi-dimensional arrays are one block.
- **A POU** (PROGRAM, FUNCTION_BLOCK, FUNCTION): laid out as a struct of its declared variables (a VAR_EXTERNAL owns
  no storage). A user function-block instance is a region of its holder of the block's size; its body is generated
  once per definition (`TypedFb`) and handed the instance's base address. Every body any POU can reach is generated
  when the program is compiled, so a refusal is the program's, never a scan's.
- **The globals**: one region, first after the guard. **A CONFIGURATION**: each program instance a region.
- **A standard block** (TON, TOF, TP, R_TRIG, F_TRIG, CTU, CTD, CTUD and the typed counters, SR, RS): a record of its outputs, in the order the
  walker's objects list them, then its private state, hidden (a TON's `Q`, `ET`, then whether it runs and when it
  started), then the inputs it keeps for a call that leaves them out, hidden too (a TON's `IN` and `PT`). A hidden
  field that keeps an input names it (`FieldLayout.input`), which is what the watch shows it by. An input
  the block already keeps as an edge's previous value (a trigger's `CLK`, a counter's `CU`) has no field of its own.
  A body writes each one as instructions over that record; runtime.ts's objects remain the walker's, so the oracle
  compares two implementations of each. The motion kernel alone is the host's
  ([typed/blocks.ts](../src/plc/typed/blocks.ts)).
- **A FUNCTION**: one region per definition, reused by every call (never live twice: recursion is refused when
  compiled). When every initial value is a literal, the region's starting bytes are kept after the first call and
  copied back on each (one `U8.set`, because resetting through the initialisers makes function-heavy code slower than
  generated code on records). A positional call whose inputs and result all hold their values is written out at the
  call site: the arguments evaluated, `enter()` (the reset), each one stored into its input's slot, `exec()`, the
  result read. A formal call, or one with a whole array or struct input, goes through the runner's argument list. A whole array or struct result is copied into a region of the call site's own, found by a walk of the program
  before the arena is made ([typed/calls.ts](../src/plc/typed/calls.ts)), so `Total(MakePt(1), MakePt(2))` holds two
  results at once. A call site that walk missed is refused, not run wrong.
- **VAR_IN_OUT** (a function block's): a scalar is copied in and back out, as the walker does. A whole array or struct
  is bound by reference: its slot holds the caller's address (U32), with a hidden zeroed copy of its own that it starts
  pointing at, as the walker's starts at a zeroed value of its own, so an unbound one reads zeros.

### Object orientation

METHOD, EXTENDS, INTERFACE and REF_TO (docs/st-conformance.md, "Object orientation and references") add four rules to
the layout, each chosen so that nothing else in it moves:

- **A derived block is its base's layout with more after it.** Its variables are the inherited ones first (the root
  class's, then each class down; program.ts `fbDecls`), so every inherited variable sits at the offset the base class's
  own code addresses it at. A method a class inherits is generated again for each class that has it (`TypedFb.method`).
  Its THIS, and every method it calls on THIS, resolve against the instance's own class, so an override applies with
  no table at run time.
- **An object-oriented instance carries its class's number first** (`#class`, a hidden U32; program.ts `classIds`):
  every block that derives, is derived from, implements an interface or has a method, and so a whole
  hierarchy alike. A call through an interface or a dereferenced REF_TO (`r^.M()`) reads it and indexes a table of the implementations
  (`TypedScope.dispatch`). A block that takes no part in object orientation has no such field, and its layout is
  unchanged.
- **A REF_TO and an interface are a U32 address.** A reference holds the address of the place it refers to (0: NULL,
  which faults where it is dereferenced: `refAt`), an interface the address of its instance (0: none: `ifaceAt`). `r :=
  REF(place)` stores the place's address, `r := r2` copies r2's slot as it is (0 too), `r <> NULL` reads the slot. Both
  start at 0, are not tags, and are left out of the watch, the memory and `deepMemory`.
- **A method's own variables are a frame on a method stack**, not a region of their own. One call is one frame, so a
  method may call itself (each call keeps its temporaries apart, as on a controller). The stack is a region of the arena
  sized for `MAX_CALL_DEPTH` frames of the largest method (runtime.ts; deeper nesting faults the scan, the walker
  counting the same calls). A frame lays out its parameters first, then its result, then the rest (program.ts
  `methodDecls`). Every implementation of one signature has them at the same offsets, so a call through an interface
  stores its arguments without knowing which implementation will run. Its body is generated as `(b, now, m)`: the
  instance at `b`, the frame at `m`. The stack is emptied at the start of every scan, since a fault leaves a scan where
  it stood. A method's whole array or struct result is copied, before its frame is given back, into a region of the
  call site's own, as a FUNCTION's is (typed/calls.ts).
- **An ARRAY of an interface** is an array of those U32 addresses (`ScalarLayout.pointer`).

The walker keeps its own model of each (walker.ts): an instance records its class (`UserFb.def`), a method runs as a
POU of its own over the instance's variables (`instanceStore`), a re-entrant call gets a POU of its own, and a reference
is a `RefCell` (the record holding the place and its key, or 0 for NULL). So the oracle compares two
implementations of each rule, not one read twice.

## The watch table

The editor reads a running program's values from a copy of the arena, not from a table built out of it
([core/watchTable.ts](../src/core/watchTable.ts)).

- **The plan.** `CompiledProgram.watchPlan()` lists where each value of `watch` is: its key, its byte address and the
  view it is read through, in the order `watch` lists them. It is made once per compiled program from the same walk
  `watch` takes (`placesInto`), so the two cannot list different keys. The walker has no plan.
- **The frame.** The sim worker sends the plan's layout once per attached program and a copy of the arena at
  `WATCH_HZ` (sim/worker.ts `plcFrame`). The copy is handed over, not cloned. On a program of 577,725 values the
  arena is 8.8 MB and copies in 0.4 ms. Its table took 215 ms to build and 100-250 ms to receive.
- **The table.** The sim client wraps layout and bytes in a Proxy (`memoryTable`) that reads a value from its
  address when asked. A reader sees the `Readonly<Record<string, TagValue>>` it always did, and each table is the
  moment its bytes were copied.
- **Arrays too long to list.** An array of more than `WATCH_ARRAY_MAX` elements is not among the keys. The layout
  carries it as a range: its key, its address and its shape (`WatchLayout.ranges`). The table answers one of its
  elements by name (`table['Big[700]']`, `'Recs[900].Ok' in table`), in any case, from the shape. A reader that
  looks names up in its own index of the keys asks `watchElementKey` when the index misses, and `watchElementsUnder`
  for the first values under such an array (the Watch dock's rows). The elements are never listed, so nothing that
  walks the keys pays for them. When a program and its globals declare the same name, the program's is the one read. A table that travels as an object does not hold them.
- **Function blocks.** An instance's outputs are keys. Its inputs, its own variables and the blocks inside it are not,
  and neither is a block inside an array or a structure. They are in the memory already, so a variable that holds a
  block is a range too, and the table answers them by name (`table['Fill.PT']`, `table['Zones[3].Timer.Q']`) at no cost
  to a scan. A shape that is a block's is `readOnly`: `setInput` does not reach it. A single write from the editor does,
  by `CompiledProgram.poke`, between scans, until a call or the body stores over it. One input is refused: one the block
  keeps only as an edge's previous value (a counter's `CU`, a trigger's `CLK`; `watchGiven` answers 'edge'), since a
  stored one would hide an edge or make one. A force holds any of them ("Forces" below). Gated by `blockWatch.test.ts`
  and `blockWrite.test.ts`.
- **Where a table still travels.** A program on the walker, and several simulated controllers in one run (their
  tables are merged by name).

Listing a Proxy's keys with `Object.keys` or a spread is slow at that size, since the engine checks the list. Code
that lists a table's keys, copies it or counts it uses the helpers in core/watchTable.ts (`watchKeysOf`,
`forEachWatchValue`, `watchKeyCount`, `overlayTable`, and `withWatchValue` in core/watchKeys.ts). What is derived
from the keys alone is kept per key set (core/watchKeys.ts), not per table.

## Forces

A force (`LocalPlcLink.setForces`) holds a value through the whole scan: whatever the program writes to it, the next
statement reads the held value. It may be a variable, an element, a field, one bit of a word, or what is inside a
function block. IEC does not say what a force is, so this rule is ours.

- **Where it is applied.** Before and after each scan, after every statement that stores something (an assignment, a
  call, a FOR counter's step), and between a block call's inputs and its body. A standard block's input is held as what
  a call gives it and is not stored by itself: a block may keep an input as an edge's previous value, so a stored one
  would hide the edge, and a block that is not called has been given nothing.
- **It costs a scan nothing until there is one.** The typed engine has two sets of bodies over one memory
  ([typed/hold.ts](../src/plc/typed/hold.ts)). The plain ones have no trace of forces. The first force generates the
  others, which call through the program's table after every store (about 5 ms for a program of 1,000 blocks, 70 ms for
  one of 20,000 statements), and releasing the last one puts the plain ones back. No state moves either way.
- **The held values are a module of their own**, made again when a force changes (about 0.1 ms). A scan with one force
  takes two to three times as long.
- **A new statement that stores** goes through `Emitter.stmt`, which follows it with the call. One that runs code between
  its stores calls `hold()` between them.
- **The walker holds by the same rule** ([held.ts](../src/plc/held.ts)), and the typed engine's is checked against it:
  `forces.test.ts` and the forced half of `stFuzz.test.ts` run both under random forces.
- **Not held through the scan**: a controller module's variables (docs/controller-module.md), which the app writes before
  and after it. A text and a constant are not forced.

## Restart

`CompiledProgram.restart()` puts a program back as it was when compiled: every variable at its starting value, every
block instance as new, the clock at zero. The scans after it are the scans a newly compiled program makes. Only a
program on the typed engine has it.

The arena holds nearly everything a program remembers, so a restart is mostly one copy. `finish()` keeps the arena's
bytes as they stand once every POU has started (`TypedProgram.built`), and `rewind()`
([typed/pou.ts](../src/plc/typed/pou.ts)) copies them back. Three things live outside the arena and are put back by
hand: each motion kernel's plan (`TypedProgram.motion`), the method stack's top, and the clocks the program builders
keep ([pou.ts](../src/plc/pou.ts)).

**Anything new a program remembers between scans goes in the arena, or is put back in `rewind()`.** State kept
elsewhere and left out survives a restart, and nothing fails until a run after one differs from a first run.
[restart.test.ts](../src/plc/restart.test.ts) is the check: every corpus program is run, written to at random,
restarted and run again, and the second run must match a newly compiled program's.

A restart renews the program only. The scheduler's phase, the process image, a link's bindings and its held outputs
belong to what was built around the program, and a host builds those again (`PlcHost.restart`). The simulator
restarts a controller for a second run of the same programs, where it used to compile them again
([src/plc/DEVICE-IO.md](../src/plc/DEVICE-IO.md), "A second run restarts the controller it had").

## Verification

1. `npm test`: the oracle compares the walker against the typed engine on the conformance corpus,
   the demo and targeted programs. It compares every scan and everything each engine holds, including the inside of
   every function block instance (`deepMemory`, which catches a stray write into an array of block instances), with
   random writes between scans. Every value must be in its declared type's form (`inForm`, against `memoryTypes`). A
   refusal is a failure there.
2. The layout validator ([typed/typedEngine.test.ts](../src/plc/typed/typedEngine.test.ts)): every place of every
   layout the corpus produces lies inside its holder, aligned, overlapping nothing.
3. The speed gate ([scanSpeed.test.ts](../src/plc/scanSpeed.test.ts)): the typed:walker ratio on four program shapes,
   each floor measured to fail with the optimisation it guards switched off.
4. `npm run bench-sim` on a real line: the fingerprint must not move across an engine change.
5. The watch plan ([watchPlan.test.ts](../src/plc/watchPlan.test.ts)): for every program of the corpus, after every
   scan, the table read from a copy of the arena through the plan is the table `watch` builds, key for key in order.
7. The restart ([restart.test.ts](../src/plc/restart.test.ts)): for every program of the corpus, the scans after a
   restart are a newly compiled program's, everything it holds compared after each.
8. The size budget ([largeWatchBudget.test.ts](../src/editor/program/largeWatchBudget.test.ts)): on half a million
   values, the readers index a program's table once and the wiring check reads it once.

These checks fail on each layout bug they exist for: wrong strides, addresses without their base, an in-out read
without its dereference, an unbound in-out at address 0, aggregate inputs copied the wrong way, results sharing the
function's region, and a standard block's edge or end a scan off. For object orientation they fail on dispatch
through an interface fixed to one class, instances without their class number, an unbound reference that does not
fault, a method keeping its temporaries, and THIS ignoring an override. Frames never given back to the method stack
are caught by the "the method stack" case in typedEngine.test.ts, which makes more calls in a scan than the stack
holds frames.
