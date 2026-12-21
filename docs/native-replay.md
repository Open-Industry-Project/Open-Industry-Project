# Native kernel replay

`oip-replay` runs captured [component](../engine/kernel/src/lib.rs) and
[guided physics](../engine/guided/src/lib.rs) records on a little-endian host.
Each record contains all inputs for one tick. The command reads binary
records from stdin and writes the results to stdout. It needs only the native
executable. Use [sweep-project](cli.md) to simulate a project with its PLC and physics.

## Compare the browser kernel with native Rust

From the repository root, run `npm run build-engine -- --test` with the
`wasm32-unknown-unknown` Rust target installed. This builds the native runner,
checks the embedded WebAssembly against a fresh build, and runs the
[comparison](../scripts/verify-engine/kernel.test.ts) under Node. The test uses
the browser's WebAssembly module and the production simulation engine.

A PLC reverses a roller conveyor and raises and lowers a blade stop beside a
moving box. The test captures each WebAssembly call over 180 simulation steps.
Idle steps can skip the kernel. The same inputs go to the native binary, and
each output header and arena must agree byte for byte. A mismatch reports its
record number and byte offset.

The [guided comparison](../scripts/verify-engine/guided.test.ts) includes
ordinary flow, a pinned case, a late alarm, a queue crossing two drives,
a reversible line with a moving blade stop and a bent conveyor with two changes of grade.
It compares the updated solver memory, positions and orientations exactly.

To keep the inputs for independent replay, set `OIP_KERNEL_TRACE_PATH` for
components or `OIP_GUIDED_TRACE_PATH` for guided physics to a new file. The directory must exist. Existing files are preserved.

```sh
OIP_KERNEL_TRACE_PATH=inputs.oip1 npm run build-engine -- --test
```

In PowerShell, set the variable for the command and clear it afterwards.

```powershell
$env:OIP_KERNEL_TRACE_PATH = 'inputs.oip1'
npm run build-engine -- --test
Remove-Item Env:OIP_KERNEL_TRACE_PATH
```

## Run a capture

Build and test from the repository root with Rust and Cargo.

```sh
cargo test --manifest-path engine/Cargo.toml --bin oip-replay
cargo build --release --manifest-path engine/Cargo.toml --bin oip-replay
./engine/target/release/oip-replay < inputs.oip1 > outputs.oip1
```

On Windows, use Command Prompt for binary redirection.

```bat
engine\target\release\oip-replay.exe < inputs.oip1 > outputs.oip1
```

One stream can contain both OIP1 and OIG1 records. An editor recording (`.oiprec`)
contains scene frames and uses a separate [recording reader](project-tests.md).
Each input replaces all state from the preceding record.

## OIP1 record

All integers and floats are little-endian. Byte offsets start at zero.

| Offset | Type | Value |
| ---: | --- | --- |
| 0 | 4 bytes | ASCII `OIP1` |
| 4 | u32 | Number of 64-bit words in the arena |
| 8 | u32 | Signal count |
| 12 | u32 | Motion capacity |
| 16 | u32 | Dirty row count |
| 20 | u32 | Drive capacity |
| 24 | u32 | Motion work count |
| 28 | u32 | Drive work count |
| 32 | f64 | Positive, finite tick duration in seconds |
| 40 | u64 array | Complete packed arena including alignment padding |

The arena starts with the numeric signals, followed by the motion columns,
dirty rows and drive columns in the order read by `oip_kernel::advance`.
Exclude the WebAssembly result word. The output header preserves all fields
except offsets 24 and 28, which hold the unfinished motion and drive counts.
The output arena has the same length as the input.

The runner accepts up to 16,777,216 words (128 MiB) per arena and reuses the
allocation. It flushes one response per input so a client can keep the process
open. EOF between records succeeds. A malformed header, incomplete record or
kernel rejection ends the stream with a nonzero exit code. Diagnostics go to
stderr with the one-based record number. Earlier complete responses remain valid.

## OIG1 record

All integers and floats are little-endian. Offsets are in bytes.

| Offset | Type | Value |
| ---: | --- | --- |
| 0 | 4 bytes | ASCII `OIG1` |
| 4 | u32 | Number of 64-bit words in the input image |
| 8 | u32 | Lane count |
| 12 | u32 | Clipped beam segment count |
| 16 | u32 | Sensor count |
| 20 | u32 | Case count |
| 24 | u32 | Number of joints between belts |
| 28 | u32 | Number of outlet bounds, zero or the lane count |
| 32 | f64 | Step duration in seconds, positive and at most one |
| 40 | f64 array | Complete solver image |

The [Rust layout compiler](../engine/guided-layout/src/image.rs) writes lanes (22 words each),
segments (7), hits (2) and cases (12). A line with joints has two more blocks
between the hits and the cases. One exclusive end index per lane locates
its contiguous range of joints. Each joint stores distance from the feed,
the combined friction coefficient and the signed downstream surface speed.

When there are outlet bounds, each lane has four more words after the joints. They give the minimum and maximum X followed by the
minimum and maximum Z. An inverted range means no outlet intersects the
lane. Following the cases, one word holds the candidate count and one per
case reserves space for the zero-based row numbers. Rust fills that list
from the published float32 positions and clears unused entries. Without
outlets both blocks are absent.

A line with blade stops, pitched decks or a nonidentity case ordering has
an extension immediately before the cases. Its first two words give the
stop count and the panel count. Each nonempty table begins with one
exclusive end index per lane, then six words per rectangle. Stops precede
deck panels. All rows give the distance along the lane, centre height,
half length and half height. A stop adds combined friction and vertical
speed. A panel adds its unit tangent in the lane's vertical plane.
Panels follow travel order. A line that only reorders cases has two zero
counts and no rectangle rows.

An optional pair of equally sized tables follows the cases and any outlet
candidates. A line
starting with boxes placed out of travel order needs the permutation from
solver row to published pose slot and its inverse. Both use zero-based
indices and cover only the surviving placed boxes. Rust checks the inverse
and writes poses, beam targets and outlet candidates in public slot numbers.
The parts phase processes outlet candidates in creation order even when
Rust visits cases in another order.

The reply repeats the header, then the updated image. Seven more float32
values per case follow the image, all XYZ positions first and all XYZW
quaternions second. These values count towards the 128 MiB record limit.
The internal contact scratch space stays in the solver.

The web host can keep one activity byte per lane after the output poses.
A full solve marks lanes that can change. A later solve may reuse other
lanes while their inputs and poses remain valid. These bytes are local
scheduling data. OIG1 excludes them so native replay independently
recomputes every pose and beam, even for a partial web step.
