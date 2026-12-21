# End-to-end tests and performance budgets

## Choosing a test server

Vite development serves the original assets. A plain `vite preview` skips
`public/_headers` and `public/_redirects`. Neither reproduces production caching
or asset delivery. Run `npm run build` first, then choose the check you need.

- **`OIP_DEV_PROD_ASSETS=1 npm run dev`**: ordinary dev, but `/models` + `/textures` come from `dist/`. Needs a prior
  build. Source-asset edits need a rebuild to show up.
- **`npm run preview:prod` / `npm run preview:slow`**: `dist/` through the real config
  ([e2e/_edge-server.mjs](../e2e/_edge-server.mjs)). `--slow` throttles to ~550 KB/s + 60 ms RTT in a real browser
  window. That profile is slower than Cloudflare usually serves, on purpose: a slow link keeps ordering bugs
  visible.
- **[e2e/verify-first-load.mjs](../e2e/verify-first-load.mjs)**: the gate. Its structural checks (renderer chunks
  loading in parallel, the building complete when the cover lifts, the catalog warm yielding to the scene) are the
  assertions. Cover time is reported, not enforced, because it is CPU-bound and machine-dependent (a GitHub runner with
  software WebGL is several times slower than a dev machine). Set `OIP_COVER_BUDGET_MS` on a
  known-quiet machine to enforce it.

Anything that depends on the host honouring the config (COOP/COEP, the no-store shell, wasm arriving compressed) can
only be proven on a real deployment, so `scripts/smoke-prod.mjs` runs against every Pages deployment, previews
included. It also reads the `wss://` collab URL out of the built bundle, so a DNS change that loses that record fails
the deploy instead of silently breaking live editing.

## Mobile performance

Measure on a real phone. A desktop browser with a phone-sized viewport and
`?gfx=low` can test layout and quality settings, but it cannot reproduce a phone's
GPU, memory bandwidth or thermal limits. The [mobile preset](../src/render/quality.ts)
has no real-device performance baseline.

Run [`?bench`](../src/editor/bench.ts) for a repeatable camera orbit. Each measurement window
records frame-time percentiles in localStorage. Check `events.complete` for an interrupted run.
Vary one setting at a time using `dpr=<n>` or `msaa=<0|2|4|8>` and inspect the resolved values
in the JSON report.
`?bench=<sec>` shortens a run and `?benchwin=2,5,8` names the windows.

## A run that differs between devices

A run is a function of the scene, the program and the step count, so two devices should play the same run, one of
them more slowly. When one does not, `?runlog` ([src/editor/runLog.ts](../src/editor/runLog.ts)) records what
happened on it: each change of the program's inputs and outputs in sim time, the cargo that moved once a sim second,
every message the page sent the sim worker, touches, the page being hidden, and sim time against the clock. Open
`/app/?scene=demo&runlog`, press Play, use the page as usual, and press **Stop and copy** once it has gone wrong. The
result is a JSON log. Review it for private data before sharing it. Compare the same scene
on a second device and find the first difference in an input, output or worker message.

The [run log gate](../e2e/verify-runlog.mjs) samples the demo every 50 ms of simulation time
with dedicated PLC scans, inline scans and the linked Rust world. It compares case counts and
the first shift, layer and arm events, then checks that stopping the recording lets the simulation
continue. To compare the linked Rust world
and the script worker on a project, use `npm run bench-sim -- <project> --engine linked` and
`--engine worker`. Check that both runs produce the same fingerprint before comparing timings.
The [PLC worker gate](../e2e/verify-plc-thread.mjs) compares a single worker with scans running
on a dedicated worker.

## Input latency

`?bench` measures frames with nobody touching the page. For the time from an input to the screen answering, run
`node e2e/perf-input-latency.mjs` against a build. It types into the PLC editor with the Problems panel mounted and
unmounted, opens and types into the command palette, clicks scene-tree rows and clicks parts in the 3D view. For each arm it prints two
readings: the time until the main thread finishes the next frame (an `idle` arm gives the frame-wait floor), and the
browser's Event Timing duration, which runs on until the frame is presented. A CPU-profile pass then splits each
input's main-thread time by source file (`OIP_FUNCTIONS=1` adds a table by function). React is bundled into the
`app` chunk, so that split needs source maps: build with
`npx vite build --sourcemap hidden && node scripts/optimize-assets.mjs`, measure, then run `npm run build` again.
Without maps it splits by chunk. `OIP_BACKEND=webgl|webgpu` forces a renderer. It prints numbers and never fails.

Compare arms within one run, because readings move a lot between runs on the same build. The Event Timing column
sits well above the next-paint one on both renderers, and a bare page with a WebGL canvas that redraws every frame
shows the same gap (`node e2e/probes/blank-input-latency.mjs`). The viewport redraws every frame, so that gap is the
browser's frame pipeline, not any one handler.

## Where the time goes at size

The demo scene is a few dozen parts and a short program, and it hides whatever costs in proportion to a project's
size. A lookup done once per rung operand, a compile done once per pooled mesh and an index of every value built
once per image were each invisible on the demo and took seconds on a 420-part line with a 25,000-line program.

`npm run profile` ([e2e/probes/profile-steps.mjs](../e2e/probes/profile-steps.mjs)) measures the editor at that
size. It builds the reference line ([e2e/_reference.mjs](../e2e/_reference.mjs)) from the built-in parts: belt
conveyors in rows with a sensor over each, every tag wired to a program that has a function block instance, an
array of structures and two rungs per station. 400 stations by default: 800 parts and a 7,625-line program whose
run holds about 210,000 values. `--stations 1000` reaches half a million values, and `--project line.oip` measures
a real project.

It then performs each step someone working in the editor does (reload, the seconds after the cover lifts, opening
the PLC dock, the ladder face, the Problems panel, Play, Stop) and prints for each: how long until its result was
on screen, the page's stalls, time working against time idle, and the functions that account for it. It runs
headed, since headless has no WebGPU, on an unminified build of its own (`.profile-build/`), so the functions
carry their names and `dist/` is left alone.

Read it this way:

- **Working against idle first.** A step that is mostly idle is waiting on something (the GPU, a worker, a frame),
  and no amount of faster script will shorten it.
- **Inclusive time says where to look, self time says what is slow.** A function high in both is the cost itself.
- **Compare runs taken one after the other.** The same step moved by 40% across an afternoon on one machine. A
  before and an after taken minutes apart can be compared; two taken an hour apart cannot.
- **A step that grows faster than the line does is a defect.** Run it at 100 and at 400 stations: four times the
  line should cost about four times as much. `largeProgramBudget.test.ts` holds the program's own stages to that.

The helper it is built on ([e2e/_profile.mjs](../e2e/_profile.mjs)) records a CPU profile around any drive of the
page and attributes a window of it by function, for a probe that asks a narrower question.

## Build budgets

`npm run build` fails on two asset budgets, the cover-gating asset set (building + dock bay) and total
models+textures, both in `optimize-assets.mjs`, and on two eager-JS checks (entry + modulepreloads, raw and brotli'd)
in [scripts/lib/eager-js.mjs](../scripts/lib/eager-js.mjs). vite's `chunkSizeWarningLimit: 6000` silences every chunk
warning, so the eager checks are the only guard on what the first frame waits for.

The two eager axes guard different costs. Brotli is wire time. Near a Cloudflare edge
([cdn-runbook.md](cdn-runbook.md)) the whole eager graph takes a fraction of a second, and the ceiling is for everyone
who isn't near one. Raw is CPU: the main thread parses and runs the uncompressed bytes before the editor exists
(`node e2e/probes/eager-boot-cpu.mjs` measures it, with a `--cpu` option). That probe is too noisy to resolve a 10%
change. Only `npm run eager-census` can.

The build warns at 4.5 MB raw and fails above 5 MB raw or 1.25 MB Brotli. The model and texture budgets are separate.
The growth check in [scripts/eager-check.mjs](../scripts/eager-check.mjs) catches accidental imports before the
total reaches a ceiling. It lists changed chunks when startup JS grows by more than 25 KB raw or 8 KB Brotli.

Locally, that growth blocks the build. Compare modules with `npm run eager-census` and record intended growth with
`npm run eager-check -- --accept`. The last accepted sizes live in `.eager-js/last-build.json` (gitignored).

CI reports growth as a warning. It looks up the pull request base or the commit before a push, then falls back
to the most recent cached sizes from main. Without a cached record, only the absolute thresholds apply.
Only pushes to main save a new baseline after the build passes.

## Draw budget

`npm run gates` runs [verify-draw-budget.mjs](../e2e/verify-draw-budget.mjs).
It fixes the camera and roof visibility, then reads `view.getStats().sceneDraws`
for the main pass. The demo budget is 288 draws. The gate compares two and six
copies of a part, allowing at most one extra draw per identical copy and four
per resized copy. It also checks that a sensor cuts both conveyor guards without
increasing the cost per pair.

**Wait for the scene to settle.** Use [sceneSettled](../e2e/_settle.mjs) on boot
and `assetsLanded(page)` after changes. This waits for `window.__oip.assetsBusy()`
to return false. For staged reveals, also wait for `view.whenPartsRevealed()`.
A fixed delay or two identical counts can miss models still loading.

Investigate unexpected improvements. A missing mesh or two parts incorrectly
sharing one material can reduce the draw count. Check the parts, materials
and visible result before attributing a change to batching.

## The e2e harness

Run Playwright checks directly with Node. Keep reusable probes in `e2e/probes/`
and local experiments in `e2e/_dbg-<name>.mjs` (ignored by Git).

[startServer()](../e2e/_server.mjs) manages the test server.

- **Server selection.** The default uses `OIP_SHARED_PORT`, a live shared server from
  `.e2e-server.json`, or a running Vite server in this checkout. Otherwise it starts a
  private server on a free port. Pass `{ production: true }` for a built site, or
  `{ isolated: true }` for a separate development server.
- **Teardown.** `vite.kill()` is a Windows tree-kill (`taskkill /T /F`), and an exit/signal net kills every server
  the process started, even on a crash.
- **WebGPU device guard.** [e2e/_gpuGuard.mjs](../e2e/_gpuGuard.mjs) watches every page for uncaptured device errors.
  A failed GPU submission can leave a blank frame without throwing. The guard counts errors from initialization
  through page close, including across reloads. Any reported error prints `FAIL` and sets a non-zero exit code.
  See [renderer parity](renderer-parity.md) for resource lifetime and native pixel tests.

### Screenshots

Use `cleanShot(page, path)` from [e2e/_shot.mjs](../e2e/_shot.mjs) for scene shots, never `page.screenshot()` or
`locator('canvas').screenshot()`. Element screenshots capture the composited page clipped to the element, so any
overlay (HUD, docks, the tour modal) is baked in, and distraction-free mode only drops the docks. `cleanShot()`
deselects (no gizmo or outline), hides every DOM node that isn't the canvas or an ancestor with `visibility:hidden`
(no reflow, so framing is untouched), shoots the canvas and restores. Raw screenshots are for verifying UI chrome.

### Batches and the shared server

Use `npm run gates -- --list` to see the required checks. Keep checks for simulation accuracy,
renderer integrity, budgets and critical workflows in that list. Run other browser checks
directly, for example `node e2e/verify-viewer.mjs`. They also run in
`npm run gates -- --all` for triage. Only failures in the required list affect the batch exit code.

For a parallel batch, run `npm run e2e:server` once in its own terminal; every `startServer()` then attaches to it.
Don't start one per terminal. Without it, each script cold-starts and cleans up after itself.

`npm run gates` starts a shared development server or reuses an existing one.
Set `OIP_GATE_NO_SHARED=1` to disable batch sharing. Avoid forcing `OIP_SHARED_PORT`
for collaboration checks. They use an isolated server with a local collaboration
endpoint. Isolated runs keep their Vite cache and lock under `node_modules/.vite/gates`.
The [texture budget](../e2e/verify-texture-residency.mjs) uses a production build.

### GPU

On Windows, headless WebGL uses the real GPU: `--use-angle=d3d11`, applied to every launch by
[e2e/_gpuArgs.mjs](../e2e/_gpuArgs.mjs) through `_gpuGuard`'s patch point. It runs the demo many times faster
than SwiftShader, cuts the batch time, and avoids a set of failures caused by contention. The headless shell may expose
a WebGPU adapter but lack the libraries to create a device. [createView](../src/render/wgpu/view.ts)
can then initialize the WebGL 2 build of the same renderer. A WebGPU leg launches through `launchWebGpu()` ([e2e/_webgpuBrowser.mjs](../e2e/_webgpuBrowser.mjs)):
Playwright's full Chromium headless (`channel: 'chromium'`), then installed Edge headless, then a headed window
opened off screen. Each headless candidate is asked for a device before a gate gets it.
The [desktop harness](../e2e/_native-window.mjs) starts the native executable in
`--bench` mode. To watch a WebGPU browser gate, set `OIP_E2E_SHOW=1`.
`OIP_E2E_SOFTWARE_GL=1` restores SwiftShader. A caller that picked a backend itself
is left alone. With a real GPU, locator actions
don't stall on frames, so the `page.mouse` workarounds in some scripts are redundant.

### The machine lease and contention stamps

A machine has one GPU, so several independent runs stacking pages on it can cause timeouts.
`startServer()` takes a machine-wide lease ([e2e/_lease.mjs](../e2e/_lease.mjs), in `LOCALAPPDATA`, so it spans
checkouts) and a second run queues. `run-gates` takes one lease for the batch and its children see it through
`OIP_E2E_LEASE`. It is advisory: after 20 min it warns and runs anyway. `OIP_E2E_LEASE_OFF=1` opts out.
The runner waits only for an existing lock. A filesystem error accessing the lock fails the run immediately.
`npm run e2e:server` must not lease (`startServer({ lease: false })`), because it holds a server for hours and owns
no browser. This lease is also what makes it safe for the gates runner to tear its server down.

The lease only serialises scripts that use it, so `run-gates` stamps each row with CPU load and node/chromium process
counts ([e2e/_load.mjs](../e2e/_load.mjs)) and prints a **CONTENDED RUN** banner when the box was busy.
The measurements help interpret timings. They cannot establish why a gate failed.

After a parallel batch the runner retries failures one at a time for diagnosis. The console and JSON reports
retain both attempts. A failing curated gate still fails the run if its second attempt passes (`FLAKY`) or
skips. A single gate or a serial batch runs once.

### Gates that pass on timing

A test that relies on event order or a fixed delay can hide a race on a fast machine.
Use [e2e/_throttle.mjs](../e2e/_throttle.mjs) to slow down Chromium for the run.

```
OIP_E2E_CPU_THROTTLE=4 NODE_OPTIONS=--import=file:///<repo>/e2e/_throttle.mjs npm run gates
```

If a failure appears only under throttling, check whether the application has a race,
the test waits for the wrong event or the timeout is too short for the slower page.

### Editing while a gate runs

These scripts drive a dev server, so a save fires HMR, and a `src/render/` edit forces a full page reload. A reload
during a `page.evaluate` gives `Execution context was destroyed`, or a half-booted app (`__oip` undefined, `Failed to
fetch` on assets). Let the tree go quiet before believing a result, or run against `npm run preview:prod`.

### Leftover servers

Call `vite.kill()` in a `finally` block. For a shared server, use its original terminal
to stop it after the batch. If a process remains, verify its port, working directory and
process ID before stopping it. Other checkouts may have active Vite and Node processes.
