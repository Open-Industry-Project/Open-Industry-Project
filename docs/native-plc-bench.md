# Measuring live PLC execution on Windows

Use the [native desktop](native-desktop.md) prerequisites and run these
commands in PowerShell from the repository root.

```powershell
$env:OIP_NATIVE_PLC = '1'
npm.cmd run native:build
$env:OIP_NATIVE_EXE = (Resolve-Path apps/native/target/desktop-plc/oip-native.exe).Path
node e2e/verify-native-editor.mjs
npm.cmd run native:headless:verify
```

Both release folders use Wasmtime by default. Keep `OIP_NATIVE_PLC=1` in the terminal for the build and editor
test. It selects this release and the `native/plc` output directory. The test verifies Rust execution in both folders.
`OIP_NATIVE_EXE` explicitly selects the executable and its adjacent editor
and worker. The [headless comparison](../scripts/native-world.mjs) checks
the standalone Rust executable against the Wasm reference. To compare PLC memory and
selected scans across targets, run [`node --test apps/native/headless/plc.test.mjs`](../apps/native/headless/plc.test.mjs).

## What the checks cover

Both editors load the same production build from the staged application.
The browser uses WebGPU with the PLC on the simulation worker. The Windows
application uses DirectX 12, the native physics solver and the Rust PLC host.
The test checks that Rust actually executes every scheduled palletizer scan.
It compares world and controller hashes at every simulated second and the
final world hash. It also compares the cameras, viewport dimensions, scene
counts and RGB channels of matched screenshots.

Open `e2e/out/native/plc/index.html` for the comparison sliders and tables.
The two JSON files beside the report include load, frame, interaction,
memory and simulation measurements. To rebuild the page from an existing
pair, keep the flag set and run `node e2e/verify-native-editor.mjs --compare`.

## Historical headless results on Windows

The archived comparison ran the packaged simulation with the real part
scripts, physics, I/O and controller. Each worker got a fresh process.
One warm-up pair preceded four measured pairs. The launch order alternated.
Every run checked the browser recording and the first headless worker's
checkpoints. The two paths used the same compiler and Rust scheduler.
They differed in the host executing the compiled PLC program and how they
transferred the process image.

The PLC timer included scheduling, latching inputs, program execution
and publishing outputs. Elapsed time included world and controller setup.
The worker step timer excluded PLC time. Neither host rendered frames.

### Worker in the matched editor build

All ten launches of the `desktop-plc` worker matched the browser recording
from the wgpu 30.0.2 comparison. The scheduler released 8,998 scans over
5,400 steps. Both paths latched 8,998 input batches. Wasmtime executed
every program body and published 5,399 output batches, one per step after
the first parts update. V8 published after each scan.

| Median and range, milliseconds | V8 | Wasmtime |
| --- | ---: | ---: |
| PLC time | 86.75 (82.02–88.21) | 81.07 (78.66–83.54) |
| Start command through final step reply | 2,632 (2,542–2,667) | 2,667 (2,568–2,719) |

System CPU utilization ranged from 25% to 41%. The Wasmtime PLC timer
was lower in all four measured pairs. Its median was 5.68 ms lower over
the entire run, about 6.5%. Median elapsed time was 35 ms longer with
Wasmtime and the ranges overlap. The measured PLC saving is small beside
the variation in the rest of the simulation. The change affects program
execution and output batching together.

### Separate worker packaged with wgpu 27

The older worker ran under much higher load. It used the saved browser
recording in `e2e/out/native/browser.json`. All ten workers matched every
checkpoint and produced the same scan and I/O counts as the newer build.
The headless process does not load wgpu. Compare hosts within each build
because the workers and system load differed between batches.

| Median and range, milliseconds | V8 | Wasmtime |
| --- | ---: | ---: |
| PLC time | 511 (386–564) | 388 (349–490) |
| Start command through final step reply | 12,079 (10,165–13,812) | 10,233 (9,614–11,936) |

The Wasmtime PLC timer was lower in all four measured pairs. Its median was
24% lower. System CPU utilization ranged from 75% to 96% while other jobs
ran. The median PLC difference of 123 ms explains only a small part of the
1,847 ms difference in total elapsed time. These samples cannot establish a
whole-simulation speedup or separate the effect of batching from the cost
of executing the program.
