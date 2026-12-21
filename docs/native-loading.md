# Factory scene preparation

The [editor](../src/render/scene/factory.ts) resolves placement and neighbouring geometry
once per scene sync. A machine retains its render template when its package, parameters
and relevant layout are unchanged. A changed guard opening can replace the guard pieces
without remounting the machine. [Rust](../engine/renderer/src/scene/compile.rs) resolves
mesh indices, draw ranges and bounds from OIR2 on both hosts.

## Repeated stations

The [500-station reference](../e2e/_reference.mjs) assigns different PLC tag names
to every belt and sensor. The full template key includes all parameters. Deduplicating
the resulting vertex arrays still requires emitting and comparing every mesh.

[Templates](../src/render/scene/templates.ts) checks the mounted drawing first, then
the last nonempty drawing emitted for the same package object. A match requires the
same seam context and all parameter values read by the drawing.
[GeometryInputs](../src/core/geometry/geometryInputs.ts) tracks these reads, including
conditional branches and key enumeration. A drawing that reads a tag name must
rebuild when that name changes. Each placement still resolves its own parameters,
materials, links, labels and animation state. The cache holds one candidate per live
package per viewport. Alternating dimensions can cause misses.

A package refresh clears both caches. A new package object starts with no shared
drawing. The existing [behavior-only edit check](../src/core/parts/partReload.ts)
allows the viewport to keep mounted templates and machines on compatible edits.
No simulation bodies, sensor values or PLC state enter the drawing cache.

## Native upload

For an asynchronous draw, [the native port](../src/render/wgpu/native.ts) constructs a
Blob from the ordered command headers and the original large columns. Word-aligned
lengths over 64 KiB in ordinary ArrayBuffers qualify. The Blob snapshots each view
before the producer reuses it. Small, shared and padded columns still go through the
command buffer. Synchronous picks and batches referring to a motion publication keep
one continuous byte array so a stale sample can be replaced at its recorded offsets.
The [Rust reader](../apps/native/src/viewport/commands.rs) receives identical bytes.

## Measurements

Run from the repository root with Node 24. These probes use the production compiler
code in a locked Node realm. No browser, GPU or worker process participates.

```powershell
node --expose-gc scripts/bench-scene-compile.mjs 500 6 --compare
node --expose-gc scripts/bench-scene-compile.mjs 500 6 --compare --browser
node --expose-gc scripts/bench-native-upload.mjs
```

The [compiler probe](../scripts/bench-scene-compile.mjs) alternates six measured
pairs after a warm-up pair. Each sample creates a fresh scene table. The isolated
control clears each package's template cache per placement while preserving the
mesh cache. The shared case uses the normal cache. Both produce 45,000 instances,
1,101,000 triangles, 13 meshes and 14 draws. All OIR2 packets matched byte for byte
by SHA-256 (724,556 bytes). The fixture omits warehouse assets, uses numeric texture
layers and excludes project generation, controller compilation and transport.

| Windows, Node 24.13.0, medians | Isolated | Shared |
| --- | ---: | ---: |
| Native row objects, build and pack | 1,090 ms | 322 ms |
| Native row objects, thread CPU | 1,000 ms | 320 ms |
| Native row objects, retained JS heap increase | 59.9 MiB | 48.3 MiB |
| Browser row objects, build and pack | 1,693 ms | 802 ms |
| Browser row objects, thread CPU | 1,422 ms | 532 ms |
| Browser row objects, retained JS heap increase | 59.5 MiB | 47.6 MiB |
| Distinct drawings, either mode | 1,000 | 2 |

Other builds ran concurrently. The two row modes ran at different times and cannot
rank the hosts. Native row wall times ranged from 649 to 1,677 ms isolated and 280
to 712 ms shared. In the browser row run, packing alone rose from 56 to 100 ms at
the median despite equal output. The native row medians were 42 and 41 ms. Only
the build phase skips drawing work. Heap deltas use forced collection immediately
before and after the timed section and exclude external buffers.

The [upload probe](../scripts/bench-native-upload.mjs) uses synthetic columns sized
from the geometry and texture totals in the native editor probe. It times synchronous
packing through the fetch call with a stub transport. Each version ran five warm-ups
and twenty samples. Request sizes and SHA-256 hashes matched across versions.

| Workload | Request bytes | Median time before / after | Median ArrayBuffer increase before / after |
| --- | ---: | ---: | ---: |
| 1,000 parts | 10,752,552 | 4.49 / 2.65 ms | 21,505,104 / 10,752,756 bytes |
| 400 conveyors | 13,252,952 | 6.39 / 3.99 ms | 26,505,904 / 13,253,236 bytes |

One full staging copy accounts for the memory difference. The actual transport
and GPU submission require the [paired editor check](../e2e/verify-native-editor.mjs).
Its factory interval includes a 250 ms asset polling cadence, editor settling and a
native acknowledgement. Repeated drawing work affects both hosts.
