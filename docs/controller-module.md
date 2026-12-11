# Controller modules

A controller module is a PLC program, or a whole soft PLC, compiled to WebAssembly so that it runs inside the simulator
in place of the program text. This is the app's own interface. Any language, compiler or PLC may produce a module that
conforms to it, and one that has another interface is adapted to this one by its own tools, outside this repository.
The app makes no exception for any of them. A program outside the simulator that wants to watch what runs in it uses the
[live link](live-link.md), which names the same variables the same way.

A module is two files: the module (`.wasm`) and its manifest (JSON,
[controller-module.schema.json](controller-module.schema.json)). `npm run check-module -- line.wasm line.json` says
whether they conform. PLC > Load Compiled Program, `npm run add-module`, or a client of the [live link](live-link.md) puts them in a project.
The desktop app then looks at the two files, until it is closed or the project holds another program: when a compiler has
written both, it loads them again, and Reload takes the new one into a running simulation. A reload is a restart, so no
value is kept through it.

This is version 1. It is experimental: it may change until this line is gone.

## The module

WebAssembly version 1, 32-bit, with one memory of its own.

| Export | Type | What it does |
|---|---|---|
| `memory` | memory | where its variables are |
| `oip_interface` | `() -> i32` | answers the version of this interface it was built for: 1 |
| `oip_init` | `() -> ()` | puts every variable at its starting value. Called once on each instance, before any task |
| `oip_run_task` | `(i32) -> ()` | scans one task, by its place in the manifest's `tasks`, and returns |
| `oip_force` | `(i32, i32, i32, i32) -> ()` | optional: holds a variable through its scans, or lets it go. See Forces |
| `_initialize` | `() -> ()` | optional: sets up a WASI reactor's runtime. Called once on each instance, before any other export |

It may import these from the module `oip`, and the functions of `wasi_snapshot_preview1` (below), and nothing else. A
module that imports anything else is refused.

| Import | Type | What it does |
|---|---|---|
| `now_ns` | `() -> i64` | the time, in nanoseconds since `oip_init` |
| `fault` | `(code: i32, text: i32, length: i32) -> ()` | stops the program. It does not return. `text` is UTF-8 that says where |
| `print` | `(text: i32, length: i32) -> ()` | a message. The app may drop it |
| `sin` `cos` `tan` `asin` `acos` `atan` `exp` `log` `log10` `round` | `(f64) -> f64` | the functions WebAssembly has no instruction for |
| `pow` `atan2` `fmod` | `(f64, f64) -> f64` | |
| the same with an `f` after the name | on `f32` | |

`log` is the natural logarithm, and `round` rounds a half away from zero. Fault code 1 is a division by zero and 2 an
array index out of bounds. Any other is the module's own. A trap is a fault too.

**The clock.** The app owns time. `now_ns` is simulated time: it stands still while the simulation is paused, runs at
the speed the simulation does, and never goes backwards. It does not move during a scan. A module may take the time
from nowhere else, so the same inputs at the same times give the same run.

**A scan.** Before a scan the app writes the program's inputs into memory, and after it reads the outputs. The app calls `oip_run_task` when a task is due, the highest priority first.

**Forces.** A held force is written before each scan and after it. Between the two the program may store over it, and
work with what it stored: a counter forced to 5000 that adds one is 5001 for the rest of the scan. A module that can do
better exports `oip_force(variable, element, bit, on)`. `variable` is a place in the manifest's `variables`, `element` a
place in its array (0 for what is none), `bit` one bit of a word, or -1 for the whole. With `on` 1 the app has just written
the value, and the module keeps it there, whatever the program stores, until it is called with `on` 0. It is called before
a scan, again when the value changes, and never within one. Each force is let go and held again when any of them changes.
A variable the module cannot hold is marked `"hold": false`, and one it cannot hold a bit of `"hold": "whole"`. The app says which forces are held and which are not.

**The app decides what is due.** Each call of `oip_run_task` scans that task once and no other, whatever the time is and
however long it has been since the last call. A module does not skip a call, or make up for one it thinks was missed. A
soft PLC with a scheduler of its own runs the task it is asked for and leaves its scheduler out of it. `check-module`
warns of a task that seems to skip calls. It can tell only where a listed integer counts the task's scans, and it does
not find every case.

**A restart** is a new instance on new memory. A module keeps nothing outside its memory.

**A fault** stops the program until it is restarted. The app reads nothing it wrote in that scan.

## WASI

A toolchain whose runtime is built on WASI preview 1 (Go's `wasip1`, Rust's standard library, C with wasi-libc) imports
some of `wasi_snapshot_preview1` even when the program opens no file. The app answers each of its functions the same way
every time, so nothing reaches a file, the network or the real clock, and the same inputs at the same times still give
the same run.

| Function | The answer |
|---|---|
| `clock_time_get` | simulated time: the monotonic clocks read 1 s at the module's start (a runtime may refuse a clock at zero), the time of day 2000-01-01 00:00:00 UTC |
| `clock_res_get` | 1 ns |
| `random_get` | numbers from a fixed seed, the same after every start |
| `fd_write` | to 1 or 2: kept, and the first line written in a call that faults is added to the fault's text. To any other: `EBADF` |
| `poll_oneoff` | a wait on a clock ends at once and moves no time. One on a descriptor: `EBADF` |
| `proc_exit` | a fault: "the program ended with exit code n" |
| `args_*`, `environ_*` | none |
| `sched_yield` | returns |
| `fd_prestat_get` | `EBADF`: no folder is open to the module |
| any other | `ENOSYS` |

A program that waits on the clock for something only a later scan would bring never returns, and the scan limit ends
it. `oip.now_ns` and `clock_time_get` read the same time.

## The limits

- Memory may ask to start at 64 MB at most. The app gives every module 64 MB from its start, and it does not grow:
  `memory.grow` answers -1. A runtime with a heap takes what it starts with before it asks for more. The manifest's
  variables must be in the memory the module asks for.
- The table may start with 65,536 entries at most, and does not grow.
- Only function types. No shared or 64-bit memory, and no garbage-collected types.
- The file may be 16 MB.
- A scan that does not return within 2 seconds is ended, and so is a start that does not within 8.

A module runs on a worker of its own. It never runs on the page, and it reaches no file, network or other part of the
app.

## The manifest

```json
{
  "oip": 1,
  "module": "<SHA-256 of the .wasm file>",
  "producer": "Example Compiler 2.1",
  "source": { "sha256": "<SHA-256 of what it was compiled from>" },
  "tasks": [{ "name": "Fast", "kind": "periodic", "intervalNs": 10000000, "priority": 1, "programs": ["Line"] }],
  "variables": [
    { "name": "Line.Eye", "type": "BOOL", "at": 1024, "dir": "in" },
    { "name": "Line.Run", "type": "BOOL", "at": 1025, "dir": "out" },
    { "name": "Line.Speed", "type": "REAL", "at": 1028 },
    { "name": "Start", "type": "BOOL", "at": 2048, "bit": 3, "address": "%IX0.3" }
  ]
}
```

`module` ties the two files together: a manifest of another module is refused. `producer` and `source` are for tools
that show or edit the program, and decide nothing here.

**Tasks** are in the order `oip_run_task` numbers them. A lower `priority` runs first. `programs` are the program
instances the task runs, and each is the first part of its variables' names. `kind` is one of:

| `kind` | |
|---|---|
| `periodic` | every `intervalNs`. The default |
| `event` | when the BOOL its `trigger` names turns on. The app looks once each simulation step, after the periodic tasks, so a pulse shorter than a step may be missed. One that is on from the start runs it |
| `step` | once each simulation step, after every other task |

Only a periodic task has an interval, and only an event task a `trigger`.

**Variables.** Names compare without case, and no two may be the same.

| Field | |
|---|---|
| `name` | `Instance.Variable`, or one word for a global. A deeper name (`Line.Timer.Q`) is shown, and not wired by name |
| `type` | an elementary type, stored as below |
| `at` | its address in the module's memory, a multiple of its size |
| `bit` | the bit of that byte, for a BOOL packed with others |
| `dir` | `in`: the app writes it before each scan. `out`: the app reads it after. Absent: the parts wired to it decide |
| `address` | an I/O address a part may be wired to it by. `%I` is written and `%Q` read |
| `constant` | `true`: it is shown and never written |
| `hold` | `false`: `oip_force` cannot hold it. `"whole"`: it cannot hold one bit of it |
| `dims` | `[{ "lo": 0, "hi": 9 }]` for an array. The elements follow one another, the last index fastest, each at a multiple of its size, unless a dimension says how many bytes apart they are: `{ "lo": 0, "hi": 9, "stride": 12 }`. The index comes after the name, or where `[]` is in it: `Line.Belts[].Speed`, whose `stride` is the size of the structure. An array has no `bit` and no `address`. Past 512 elements, or 50,000 listed in all, an element is found by name and not wired. One with `[]` in its name is listed at any size, and past 50,000 in all is left out. Past 16 MB in all, an array is left out |
| `length` | what a STRING or a WSTRING holds: bytes of UTF-8, or UTF-16 units. 1 to 32,767 |
| `form` | how a text is stored: `length` (the default), `zero` or `after`, below |
| `unit` | what a time or a date counts: `ns` (the default), `us`, `ms`, `s` or `d` |
| `size` | the bytes a time or a date is stored in: `8` (the default), or `4` for a signed 32-bit integer. `{ "type": "TIME", "unit": "ms", "size": 4 }` is a TIME kept as 32-bit milliseconds |

| Types | Stored as |
|---|---|
| `BOOL` | a byte, 0 or 1 (or one bit of one) |
| `SINT` `USINT` `BYTE` | 8 bits |
| `INT` `UINT` `WORD` | 16 bits, little-endian |
| `DINT` `UDINT` `DWORD` | 32 bits |
| `LINT` `ULINT` `LWORD` | 64 bits. Shown, and not wired to a part, whose values do not hold one exactly |
| `REAL` `LREAL` | IEEE 754, 32 and 64 bits |
| `TIME` `LTIME` | nanoseconds, or its `unit`, a signed 64-bit integer, or 32-bit by its `size`. Shown in milliseconds, and not wired to a part, as are the next two rows |
| `DATE` `LDATE` `DT` `LDT` | nanoseconds since 1970-01-01 00:00, as a TIME is stored. A date is its midnight |
| `TOD` `LTOD` | nanoseconds since midnight, as a TIME is stored |
| `STRING` | UTF-8, by its `form`. `length`: an unsigned 16-bit length in bytes, then room for `length` of them, aligned to 2. `zero`: up to a zero byte, with room for `length` and the zero, at any address. `after`: room for `length` bytes and a zero, then the length at the next even address, aligned to 2. Text is not wired to a part |
| `WSTRING` | the same of UTF-16 units, aligned to 2 |
| `CHAR` `WCHAR` | one byte, or 16 bits: a code from 0 to 255, or a UTF-16 unit. 0 is none |

## One by hand

A belt that stops at an eye, in C. The variables are at an address of their own choosing, so the manifest can name it.

```c
#include <stdint.h>
#define IMPORT(n) __attribute__((import_module("oip"), import_name(#n)))
#define EXPORT(n) __attribute__((export_name(#n)))
IMPORT(now_ns) int64_t now_ns(void);

struct Line { uint8_t eye, run; int32_t count; int64_t since; int64_t held; };
#define LINE (*(struct Line *)1024)

EXPORT(oip_interface) int32_t interface(void) { return 1; }
EXPORT(oip_init) void init(void) { LINE = (struct Line){ 0 }; }
EXPORT(oip_run_task) void run(int32_t task) {
  LINE.count++;
  if (!LINE.eye) LINE.since = now_ns();
  LINE.held = now_ns() - LINE.since;
  LINE.run = !LINE.eye || LINE.held > 1500000000;   /* let it go after 1.5 s */
}
```

```
clang --target=wasm32 -O2 -nostdlib -Wl,--no-entry -Wl,--global-base=4096 -o line.wasm line.c
npm run check-module -- line.wasm line.json --stamp
```

```json
{
  "oip": 1,
  "module": "0000000000000000000000000000000000000000000000000000000000000000",
  "tasks": [{ "name": "Main", "intervalNs": 10000000, "programs": ["Line"] }],
  "variables": [
    { "name": "Line.Eye", "type": "BOOL", "at": 1024, "dir": "in" },
    { "name": "Line.Run", "type": "BOOL", "at": 1025, "dir": "out" },
    { "name": "Line.Count", "type": "DINT", "at": 1028 },
    { "name": "Line.Held", "type": "TIME", "at": 1040 }
  ]
}
```

`--stamp` writes the module's hash into the manifest.

## A runtime in Go

A soft PLC written in Go builds as a WASI reactor. Its variables move through a global array, whose address is fixed
when the module is linked, so the manifest can name it. The PLC's own runtime goes where the comments are.

```go
package main

//go:wasmimport oip now_ns
func nowNs() int64

var io [64]byte // the manifest lists the variables at their place in io

//go:wasmexport oip_interface
func oipInterface() int32 { return 1 }

//go:wasmexport oip_init
func oipInit() { io = [64]byte{} /* build the runtime, its clock reading nowNs */ }

//go:wasmexport oip_run_task
func oipRunTask(task int32) { /* read the inputs from io, scan the task once, write the values to io */ }

func main() {}
```

```
GOOS=wasip1 GOARCH=wasm go build -buildmode=c-shared -o line.wasm .
```

`io`'s address is `uintptr(unsafe.Pointer(&io[0]))`, the same in every instance of one build. A tool that writes the
manifest can export a function that answers it and call it once.
