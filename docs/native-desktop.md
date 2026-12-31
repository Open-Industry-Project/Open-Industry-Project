# Native desktop editor

The [desktop app](../apps/native) opens the palletizer in the
React editor. Rust owns the window and draws the viewport
through [oip-renderer](../engine/renderer). The
[Chromium Embedded Framework](https://github.com/chromiumembedded/cef) (CEF)
draws the editor interface as a transparent layer above the viewport.
For the palletizer and supported OIP Script scenes, the editor runs Play,
Replay and PLC checks in a [standalone Rust worker](native-world.md)
(`oip-headless`). It handles commands, scheduling, world updates,
contacts, component execution and PLC compilation.
The [Wasmtime host](../engine/plc-host) executes the compiled scan modules.
Projects using JavaScript `behavior.js` parts or external controller
modules run in CEF's Web Workers.

The desktop app also supports project folders, file watching, TCP PLC
connections, MCP and Live link. See [native services](native-services.md)
for supported transports and permissions.

## Platforms

| | Windows | Linux | macOS |
| --- | --- | --- | --- |
| Architecture | x64 | x64 | arm64, x64 |
| Graphics | DirectX 12 | Vulkan, on X11 or Wayland | Metal |
| Editor and viewport | Two DirectComposition layers | One wgpu surface | One wgpu surface |
| Chromium frames | Shared GPU texture | CPU buffer | CPU buffer |
| Title bar | Drawn by the editor | Drawn by the system | Drawn by the system |
| Dialogs and folder picker | Win32 | `zenity` or `kdialog` | `osascript` |
| 3D mouse through the host | Raw Input | No | No |
| Staged release | `oip-native.exe` | `oip-native` | `Open Industry Project.app` |
| Packaging | [Setup.exe](native-services.md#installers), [MSIX](native-services.md#msix-package) | [.deb, AppImage](native-services.md#installers) | None |

[desktop.yml](../.github/workflows/desktop.yml) builds all three platforms, with macOS on arm64.
It runs the Rust and headless tests and compares native results with Wasm on each. It opens the
editor only to check that the installed packages start. `npm run native:verify` covers the window.

## Run it

Every platform needs a Rust toolchain, Node 24 or later and a driver for its graphics API.

- **Windows:** Windows 11, the MSVC Rust toolchain, Visual Studio C++ build tools and a Windows SDK.
  The build script requires Windows `tar` with bzip2 support to unpack the Chromium SDK.
- **Linux:** the libraries Chromium loads. The Linux job in
  [desktop.yml](../.github/workflows/desktop.yml) lists the Ubuntu 24.04 packages. Install `zenity`
  or `kdialog` for the folder picker and the approval dialogs.
- **macOS:** the Xcode command line tools.

Install the web dependencies with `npm ci`. Run these commands in the repository root.
On Linux and macOS, leave `.exe` off the program names below.

| Command | Result |
| --- | --- |
| `npm run native` | Build and launch from `apps/native/target/desktop-dev/`. Reuses the optimized web editor when it is up to date. |
| `npm run native:dev` | Launch from `apps/native/target/desktop-dev/` with Vite HMR proxied through the native loopback host (add `-- --no-rust` to reuse an existing native binary; set `OIP_DEV_URL` to attach to an existing Vite server). |
| `npm run native:build` | Build the production editor, compile Rust in release mode and stage the application. |
| `npm run native:installer -- --version 2026.12.10` | Build `Setup.exe` on Windows, or a `.deb` and an AppImage on Linux, from the staged release. See [installers](native-services.md#installers). |
| `npm run native:package` | Package the staged Windows release as MSIX with the Windows SDK. See [native services](native-services.md) for signing and updates. |
| `npm run native:headless` | Compile the palletizer and run 90 simulated seconds in the standalone Rust executable. |
| `npm run native:headless:build` | Embed the compiled palletizer in `apps/native/target/release/oip-headless.exe`. |
| `npm run native:headless:verify` | Compare world and PLC checkpoints with the browser build and the saved run, and operate six controls. |
| `.\apps\native\target\desktop\oip-headless.exe --project examples/projects/jam-detect --steps 120` | Simulate a project without the editor or Node. Print timing, solver counts and recording checkpoints as JSON. |
| `npm run native:plc-demo` | Export the editor's configured palletizer to `apps/native/target/demo-plc.st` and run 9,000 scheduler ticks in the standalone Rust scanner. Inputs stay at their initial values. |
| `node --test apps/native/headless/plc.test.mjs` | Compare native PLC memory and sampled values with Wasm after a release build. |
| `node scripts/native-factory-bench.mjs 5 4 --station-arrays` | Run four rounds of five simulated seconds on each factory. Compare world and PLC hashes every second. |
| `cargo run --release --locked --manifest-path engine/plc-host/Cargo.toml --example scan_st -- examples/machines/StageCarton.st 10` | Compile a [supported ST file](plc-typed-storage.md#building-a-controller-from-source) directly in Rust and run it in Wasmtime without Node or the editor. |
| `npm run native:verify` | After a release build, test the solver, compiler service, PLC diagnostics and live edits, window composition, input, crash recovery, outside connections and the browser comparison. The editor checks require Playwright and a GPU. |
| `cargo test --release --locked --manifest-path apps/native/Cargo.toml` | Check the command reader and asset boundary. |

The first build downloads the matching [CEF SDK](#chromium)
and builds Wasmtime. Compiling Cranelift for the first time can take
several minutes. On Windows, launch the staged application from Explorer or PowerShell.

```powershell
npm.cmd run native:build
.\apps\native\target\desktop\oip-native.exe
```

On Linux run `apps/native/target/desktop/oip-native`. On macOS open
`apps/native/target/desktop/Open Industry Project.app`.

### Load a project or run headlessly

From the repository root after a release build, these commands import a
copy in the editor, simulate an archive, and run the built-in palletizer
for 90 simulated seconds.

```powershell
$app = '.\apps\native\target\desktop'
& "$app\oip-native.exe" --project (Resolve-Path examples/projects/jam-detect)
& "$app\oip-headless.exe" --project examples/plc/Jam-FBD.oip --steps 120
& "$app\oip-headless.exe" --steps 5400
```

The [Rust reader](../engine/project/src/lib.rs) assembles folders, editor
snapshots and ordinary stored or DEFLATE-compressed ZIP projects. It
resolves the scene, part sources, device definitions, tests, tutorials
and program files in manifest order. Both input and expanded references
have a 512 MiB limit. An external controller module runs in Wasmtime. The [headless driver](../apps/native/headless/src/main.rs) and the
linked browser world use the [Rust project compiler](../engine/world/src/project.rs)
to bind supported OIP Script sources and controllers. A project that needs
sandboxed JavaScript must run in the editor. The executable includes the
palletizer when built through `npm run native:build`.

The desktop opens the imported copy as a new library document. Only the
command line supplies a path. The authenticated import endpoint returns
the assembled document once and cannot write to the source. A reload
opens the library copy. With no argument the app opens the demo.

Headless runs need no window, display or GPU. The JSON summary includes
world and PLC checkpoints at whole seconds and at the end of the run.
`loadMs` includes reading the project, creating the world and attaching
its controller. `runMs` covers the requested steps. `elapsedMs` includes
both phases and excludes process startup.

After a release build, run [`node scripts/native-projects.mjs`](../scripts/native-projects.mjs)
to compare saved checks, flow events and final world and controller
checkpoints across the CLI, the browser build and the [saved runs](native-world.md#saved-runs).

### Build and runtime files

`OIP_NATIVE_PLC=1` selects the separate `apps/native/target/desktop-plc`
release folder for builds and verification. Both folders use Wasmtime by
default. Set `$env:OIP_NATIVE_PLC = '0'` before launching to use the Chromium
script worker for comparison.
`OIP_NATIVE_EXE` overrides the test executable path.

Keep the whole folder together. The [build script](../scripts/native.mjs)
puts the optimized editor in `dist` and stages `oip-headless` and
Chromium beside `oip-native`. On macOS they go inside the app bundle. Node is a build and test dependency.
The [desktop workspace](../apps/native/Cargo.toml) keeps winit and CEF
dependencies out of the engine workspace. After changing shared Rust code,
[rebuild the corresponding browser modules](unified-engine.md#rebuilding-the-engine)
before running `npm run native:build` for a comparison. On Windows
this shell selects DX12 to use DirectComposition. The headless renderer can still use Vulkan.

The default launch opens a fresh demo. Save a project to keep edits.
The editor stores local projects in the Chromium profile, `NativeCEF` in the app data folder:

- **Windows:** `%LOCALAPPDATA%\OpenIndustryProject`
- **Linux:** `$XDG_CONFIG_HOME/OpenIndustryProject`, or `~/.config/OpenIndustryProject`
- **macOS:** `~/Library/Application Support/OpenIndustryProject`

The regular launch
reserves `127.0.0.1:28173` for a stable storage origin and fails if another
process owns the port. Only one process can use the profile at a time.
A second launch brings the first window forward and exits. With `--project`,
it reports that the app is already running. The test runner uses an
ephemeral port and a fresh profile.

### Links from the browser

The website's **Open in Desktop App** opens an `openindustry://open` link
([desktopLink.ts](../src/editor/desktop/desktopLink.ts)). In a shared project the app joins the same project.
Otherwise the browser puts its project in a private document on the collaboration server, and the app asks before it
imports a copy. A running app saves the open project, then loads the editor again at the link. A second start hands
its link to the first.

Any web page can fire such a link, so [link.rs](../apps/native/src/link.rs) accepts only the ids that Share makes, and a
collaboration server's address. It refuses a command line on which a link is followed by other arguments.

| | What registers `openindustry` |
| --- | --- |
| Windows | The [installer](../apps/native/packaging/installer.nsh) or the [MSIX manifest](../scripts/native-package.mjs). A staged build that was not installed gets no links. |
| Linux | The `.deb`. An AppImage or a staged build does it itself at each start: a desktop entry in `~/.local/share/applications` and `xdg-mime`. The entry also gives the window its name and icon in the dock. |
| macOS | `CFBundleURLTypes` in the [app bundle](../scripts/lib/nativeCef.mjs). |

`e2e/verify-native-links.mjs` runs the button's code in a browser and gives the links to the app.

### Updates

An installed app looks for a newer version 15 seconds after it starts and then every six hours, and when someone
chooses **Help > Check for Updates**. [update.rs](../apps/native/src/update.rs) reads the feed that
[installers](native-services.md#installers) are published to. Chromium's network makes the requests, so the
system's proxy and certificates apply.

- **Windows:** the app downloads the installer, checks its SHA-512 and that Automation Standard LLC signed it, and
  shows a notice with **Restart Now**. Otherwise the update installs when the app closes. Nothing restarts by itself,
  and the project is saved first. With **Settings > General > Install updates automatically** turned off, the app
  only says that there is a newer version, and downloads and installs it after **Update**. Turning it off also takes
  back an update that waits for the app to close. The host keeps the choice in `Native/manual-updates.txt` in the
  app's data folder.
- **Linux:** the app says that there is a newer version and links to the download.
- **Installed for all users:** the app checks only when asked, and refers to the administrator.
- **Staged builds and MSIX:** no check. They have no `release.json` beside the program.

`e2e/verify-native-update.mjs` runs an update against a local feed, up to the start of the installer.

### Projects from the Electron app

The first start brings over what the Electron desktop app stored in `Open Industry Project` under `%APPDATA%`,
`~/Library/Application Support` or `$XDG_CONFIG_HOME`: its projects with their models, the folder each project
lives in, the parts shelf, the records of shared projects and the editor's settings. The old profile is only read.

[legacy.rs](../apps/native/src/legacy.rs) copies that profile's databases, and a
[hidden page](../apps/native/src/chromium/legacy.html) opens the copy on the old app's origin, `oip://app`, so Chromium
decodes its own format. [legacyImport.ts](../src/editor/desktop/legacyImport.ts) stores the records before the
editor boots, then loads the page again because the settings are read while modules load.

- A project, model or setting that this app already has is never replaced.
- A project whose folder already belongs to a project here is left out, unless it has edits that never reached the
  folder. Then it comes over without a folder.
- The old app must be closed. If it is open, the editor says so and tries again at the next start.
- `legacy-import.json` in the app data folder's `Native` records that the import is done. After three failed
  attempts the app stops trying. Delete the file to run the import again.
- Network approvals, the Agent connections and Live link switches, the window's size, and the browser's offline copies
  of other people's rooms are not brought over.

### Chromium

The [cef crate](https://github.com/tauri-apps/cef-rs) supplies the bindings. Its
version in [Cargo.lock](../apps/native/Cargo.lock) names the SDK that belongs to
it. [nativeCef.mjs](../scripts/lib/nativeCef.mjs) downloads the platform's SDK once
(181 MB on Windows), checks its checksum and unpacks it into
`apps/native/target/cef-<version>`. To move to a new version, change the crate's
version, run `cargo update -p cef` and put the new archive names and each platform's checksum
into the script.

The Windows sandbox requires CEF's launcher. The build stages the SDK's
`bootstrap.exe` as `oip-native.exe` with the project's name and icon.
The launcher loads `oip-native.dll` and supplies the sandbox.
Linux and macOS run the `oip-native` binary directly. The macOS bundle also holds the helper
apps that Chromium starts.

The staged Windows application omits the WebGPU and software WebGL files because
Rust draws the viewport. It includes the full `locales` directory (53 MB).
Chromium follows the system display language and needs the corresponding
locale file to start.

The app turns off Chromium's background services: component and trial updates,
domain reliability reports, network time, the on-device language model and the
translator, whose models would come through the component updater.
[verify-native-quiet.mjs](../e2e/verify-native-quiet.mjs) leaves the editor alone for
more than three minutes, then reads Chromium's network log and fails on any
connection outside this computer.

## Window and input

The main window starts maximized on first launch. On close, the app saves its
normal size, position and maximized state in `Native/window-state.json` in the
[app data folder](#build-and-runtime-files). If the saved
title bar is off screen, the system chooses a new position. Launches with
`--bench`, `--width` or `--height` ignore the saved state and leave it unchanged.

[winit](../apps/native/src/chromium.rs) owns every window and its messages.

On Windows, the system allows [two DirectComposition targets](https://learn.microsoft.com/en-us/windows/win32/api/dcomp/nf-dcomp-idcompositiondevice-createtargetforhwnd)
in one window, one above the other. The lower one holds the [viewport](../apps/native/src/viewport.rs)'s
DX12 swapchain. The upper one holds the [editor's picture](../apps/native/src/chromium/overlay.rs)
and covers the whole client area. Either side presents without waking the other. The
scene keeps moving while the page is busy, and a still scene is not drawn again while
the page animates.

On Linux and macOS, one wgpu surface covers the window. The
[compositor](../apps/native/src/viewport/composite.rs) draws the scene into its rectangle, then
blends the editor's picture on top in the same pass. A change to the page alone reuses the last
scene.

The editor's root, body and viewport backgrounds are transparent.
The editor keeps a transparent HTML canvas as its input element. It creates no
graphics context there. The page draws the editor's dock panels, toolbar,
drop-downs, tooltips, loading cover, menus and dialogs above the scene. The native renderer
draws selection, gizmos and scene annotations. One DOM owns focus and hit testing.

Linux and macOS keep the system title bar. GNOME draws none on Wayland, so winit
draws one there in the Adwaita style. On Windows,
[frame.rs](../apps/native/src/chromium/frame.rs) drops the OS caption bar with
`WM_NCCALCSIZE` while keeping `WS_CAPTION` and `WS_THICKFRAME` for Windows 11
rounded corners, drop shadow, resize borders, Aero Snap and the Snap Layouts
flyout on Maximize hover. The editor's 48px toolbar sits at the top edge and
hosts the window buttons ([NativeWindowControls.tsx](../src/editor/components/NativeWindowControls.tsx)).
CEF's `DragHandler` reports `-webkit-app-region` areas so `WM_NCHITTEST`
returns `HTCAPTION` over empty toolbar space and `HTMINBUTTON` / `HTMAXBUTTON` /
`HTCLOSE` over the caption buttons. Popped-out panels use the same frame at
32px height over their header row.

### The editor's picture

On Windows, Chromium draws the page into a shared GPU texture. The texture is
available only during the paint callback on the UI thread, which also
processes input and picks. The app copies it into one of two textures
on the compute queue. The graphics queue can then copy the result into
the swapchain without blocking input. If both textures are busy, the
app skips the paint and requests another.

In a busy scene, the callback waited 0.5 ms on the compute queue,
1.2 ms on the copy queue and up to 22 ms on the graphics queue.

On Linux and macOS, Chromium paints into a CPU buffer. The
[overlay store](../apps/native/src/chromium/overlay_unix.rs) keeps the latest picture for the
compositor to upload.

The page paints only when something in it changes. A dedicated VSync thread in
[vsync.rs](../apps/native/src/chromium/vsync.rs) waits on DWM VBlank (`DwmFlush`) on Windows, or
on a timer at the monitor's refresh rate elsewhere,
and drives Chromium's external `BeginFrame` so `requestAnimationFrame` stays in
phase with the display, including fractional refresh rates. The native viewport
prefers `PresentMode::Mailbox` when available (falling back to `Fifo`) so the
newest camera frame replaces an unpresented frame on the next scanout.
On Windows, Chromium and the viewport can use different graphics adapters. The app
identifies the adapter by opening the shared texture. If Chromium cannot
use the GPU, the app copies pixels through an upload buffer.

### Input

[input.rs](../apps/native/src/chromium/input.rs) translates winit events
into Chromium events in page coordinates. Pointer capture, text editing,
wheel navigation and dragging use the browser editor's input handlers.
The native host supplies the window functions that CEF needs in windowless mode.

- **Cursors and dragging.** The host displays Chromium's cursor and drag
  image. External files arrive through an OLE drop target on Windows and winit's
  file events elsewhere.
- **Pointer lock.** Freelook and walk mode confine the pointer to the window
  and use relative hardware movement (`DeviceEvent::MouseMotion`). Absolute
  pointers and synthetic test messages use cursor deltas.
- **Drop-downs and pickers.** The host composites these above the page and
  reports the window's client area as the available screen space.
- **Tooltips, suggestions and eyedropper.** A [page script](../apps/native/src/chromium/page.js)
  draws tooltips and text suggestions, requests the colour at a click and
  handles Escape to exit fullscreen or release a lock.
- **Text input methods.** The candidate window follows the caret. A click
  or loss of keyboard focus preserves unfinished text. Password fields
  receive typed characters directly.
- **Pens.** On Windows, the host uses mouse events for pen input because winit
  reports the pen as a finger.
- **3D mice.** On Windows, [mouse3d.rs](../apps/native/src/chromium/mouse3d.rs) registers for
  Raw Input multi-axis controllers (`0x01:0x08`) while focused and forwards
  HID reports and hot-plug events over CEF IPC (`window.__oipNative.mouse3d`). See
  [3D mouse](mouse3d.md).
- **Shortcuts.** The page handles New, Open and the simulation keys
  F5, Shift+F5, F6 and F7. Menu-only keys such as F11 and Ctrl+Shift+W
  are inactive because the window has no native menu bar.
- **Text menus.** Right-clicking a field or selection opens Chromium's
  context menu, including spelling suggestions. The host forwards
  keystrokes while the menu is open.
- **Downloads and links.** Save As opens in Downloads the first time
  and remembers the last folder. Web links open in the default browser.
- **Folder imports.** The native folder picker passes the selected folder
  to the page through the drop handler.
- **Dialogs.** `alert` and `confirm` block input in all editor windows.
  The simulation keeps running. The viewport can continue drawing until
  a change needs the page, such as a new product, speed or grip state.
- **Pop-out panels.** Each winit window contains a Chromium view with
  access to the editor through `window.opener`. It has no direct host API.

### Moving docks

The editor rounds the canvas edges to physical pixels and sends the bounds
and page size to the host. The host positions and scales the scene independently
of the swapchain dimensions, preserving the pixel-ratio cap. Moving a dock or
changing display scale can therefore change the bounds without resizing the
canvas buffer.

Because the editor and viewport present independently, a moving dock can
expose the area just outside the viewport for a frame. During layout changes,
the host extends the scene underneath the docks while keeping the view aligned.
Before collapsing a dock, the editor waits for the GPU to finish the wider
frame. Half a second after the layout settles, rendering returns to the
viewport bounds. A replacement swapchain goes above the old one only when
its first frame is ready. Resizing in place would clear its contents.

### Limits

- The Windows tests covered a Radeon 780M at 100% and 125% display scale
  on Windows 11 x64. Other GPUs, dual-GPU systems and multi-monitor setups
  remain unverified.
- The measurements on this page are from Windows. CI does not open the editor
  window on any platform.
- Screen readers see an empty window because the app does not forward
  Chromium's accessibility tree to the system.
- The eyedropper samples only its own window. The page follows system
  scaling and has no independent zoom.
- H.264 clips in [tutorials](project-tutorials.md) appear blank because this
  CEF build lacks a decoder. Use VP9 in `.webm` or AV1 in `.mp4`.
- Automated input tests send messages to an offscreen window. They do
  not cover physical input methods, touch, pens, Explorer drag-and-drop
  or pointer confinement in walk mode.
- Chromium's sandbox is unverified inside an MSIX package.

## Scene and frame ownership

The page loads the same optimized `dist/app/` as the other shells. The
[loopback host](../apps/native/src/host.rs) checks the requested host, serves
files inside the canonical build directory, supplies COOP/COEP for worker
isolation and requires both the editor origin and a random per-launch token
for commands. It exposes no general filesystem or process API. Its
[server](../apps/native/src/http.rs) gives each connection a thread. A stream, an
open folder picker or a slow reader holds up no other request. Chromium opens at most
six connections to the host, and the page keeps at most four of them as streams. The shell
restricts navigation to its own editor, opens no window but the editor's own panels
and omits PWA updates.

1. [The view loader](../src/render/wgpu/load.ts) selects the native port only
   when the host supplies it. The browser loader
   retains its WebGPU and WebGL paths.
2. [SceneTable](../src/render/scene/table.ts) and the texture atlas send
   [OIR2 mesh batches and placement runs](renderer-parity.md), texture
   bindings and row updates. The [native port](../src/render/wgpu/native.ts) groups the
   columns into a little-endian binary request. An opcode and scalar each use
   one 32-bit word. A typed array carries its byte length followed by its bytes
   and padding to the next word. The [reader](../apps/native/src/viewport/commands.rs)
   borrows aligned slices directly. Geometry, textures and motion bindings stay
   resident across camera changes. Small batches up to 64 KiB (camera updates,
   overlays, motion references and placement previews) go asynchronously over CEF
   binary IPC (`bridge.rs`), bypassing loopback HTTP and Chromium's network service.
   Draw requests above 64 KiB stream over HTTP as a binary Blob.
   Under automation, sending a 20.6 MB geometry batch as an inline byte array
   took 642 ms. The same batch as a Blob took 78 ms. The debugging connection
   can expose inline POST data in its network events. This test does not
   establish the cost of a normal launch with debugging disabled.
3. The editor samples camera and tool state on animation ticks. A still,
   unchanged viewport sends no draw. While a presentation is pending, the
   editor continues accepting input and keeps changes in its table. The
   [render thread](../apps/native/src/viewport.rs) applies ordered edits,
   acquires the surface, calls `Renderer::draw` and presents. Acknowledgements
   carry counters. A camera draw alone uses 76 request bytes.
4. Rust casts rays against the resident geometry and returns five floats per
   hit. The editor resolves those rows to parts. Placement previews use the
   asynchronous port. Presses and drops can get an immediate answer through
   the [shared memory query](#picking-and-group-drags). Sequence numbers preserve ordering
   across picks and asynchronous draw requests. No scene images cross the port.
5. The [window composition check](../e2e/verify-native-composition.mjs)
   verifies the staged editor. The [browser comparison](../e2e/verify-native-editor.mjs)
   requests diagnostic images outside the timing loop. Normal presentation
   never reads the framebuffer back.

## Picking and group drags

[bridge.rs](../apps/native/src/chromium/bridge.rs) gives the editor's main page one
synchronous function. It runs in Chromium's page process and takes a range of an
`ArrayBuffer`. The request goes into shared memory, and a message named after the launch token hands that
to the host. The render thread writes its answer into the same memory and
stores a status word last, for which the page process waits. The pages of panels and any
other address get no such function.

Draws and queries share
one ordered queue. A query can include pending geometry edits. The renderer
applies these once before testing the geometry. Highlight changes wait for
the next draw. A world-space ray can share the sequence number of a single
display update and run immediately on either side of it. A missing edit,
live pose or pending retry requires the ordered path. The editor stops waiting after 15 seconds.
Only the benchmark in
[native-picking.mjs](../e2e/probes/native-picking.mjs) uses synchronous
HTTP for comparison. Draws still use asynchronous binary requests.

While placing a part, the editor requests the next surface asynchronously.
During a request it retains only the newest pointer position. Canceling the
session prevents a late result from staging a part. The native view keeps
the most recent raw single-ray result. The origin,
direction and distance limit must match at float32 precision. A draw,
pending edits or another query invalidate reuse. The editor resolves
visibility, exclusions and owners again on every call. One click can
therefore check cargo, links and parts using the same intersection rows.

For group moves, [the editor](../src/editor/controller/snapRest.ts)
collects the parts needing a new support height. The native renderer
answers their downward rays together, with a hit count for each ray
including misses. Vertical drags reuse the support under each unchanged
footprint. Dropping the selection checks all the supports again. The browser
uses individual casts with the same support filtering.

The first rigid preview binds draw rows to part roots in
[the Rust viewport](../apps/native/src/viewport/drag.rs). A shared
translation takes one 32-byte command per update regardless of selection
size. Independent placements and rotations update the root transforms.
Rust composes each root and its local draw transforms in double precision
and writes the existing renderer rows for shading, shadows and picking.
The editor owns pointer constraints, snapping, transient state and undo.
Cancel restores the original poses. Commit creates one edit.

The [native texture decoder](../apps/native/src/viewport/textures.rs) runs
on the threads of the loopback server. It reads opaque power-of-two WebP squares from the
packaged assets and builds the color or roughness mip chain. A wall sheet
is decoded once for a group of tiles. Cropping before filtering keeps light
from adjacent tiles out of each mip. The editor submits a single-use ID
with the target layers. A 48 MiB limit bounds pending image storage.
Unsupported images, including those with alpha, orientation or a color
profile, use the page's decoder. It also handles arbitrary resampling.

Rust supplies white placeholders from a per-size cache. Each placeholder
takes a 12-byte command. A roughness upload from the page carries the sampled green and
alpha bytes for each texel. Rust restores the constant red and blue
channels before the ordinary RGBA upload, including the common mip tail
of a material that mixes 256 and 512 pixel maps.

The page drops immutable decoded texture pixels after upload.
A later upload can regenerate them from the source. Dynamic labels keep
their pixels. Idle model decoders exit, and the catalog loads unopened
models on demand. Minimizing the window tells Chromium that the page is hidden,
which stops its animation ticks and paints and [pauses a run](sim-clock.md). While
a program follows the run through a [Live link](live-link.md) stream, the page stays awake.

## Simulation and PLC execution

[SimClient](../src/sim/client.ts) starts a [proxy worker](../src/sim/native.worker.ts)
on first use in the native editor. It opens a stream through the authenticated
loopback host. The [Rust supervisor](../apps/native/src/simulation.rs) puts
each child in a job on Windows. On Linux the kernel ends the child if the shell dies. Closing the stream, replacing the session or
exiting the shell ends the child. Stop freezes the run for recording review.

### Starting a scene

The [session](../src/sim/nativeWorldSession.ts) collects the initial controls
and PLC attachment. It sends live placements, package signatures, OIP Script
sources for parts outside the catalog and controller bindings to
[oip-headless --worker](../apps/native/headless/src/worker.rs).
The [scene compiler](native-world.md#ownership) checks the signatures and
rebuilds guided lines, contact bodies, seams, sensors and supported custom rigs
at the requested frequency. The executable compiles the live PLC source.
A mismatch requests fresh bindings from a disposable sandbox worker on the
same connection. `sim.stepStats.nativeSceneCompiled` identifies a direct
Rust binding. The renderer still uses the editor's scene compiler to
describe meshes, materials and asset changes.
The process runs the same [World](../engine/world/src/lib.rs) as the CLI.
It publishes fixed-step cargo, rig and beam samples directly to the native
renderer through the mapped motion ring. The editor receives changed
records and binary pose rows for selection and inspection at up to 20 Hz
during live play, with watch values at up to 10 Hz. During a batch of
paused steps Rust accumulates belt travel each tick, skips intermediate
copies to the ring and publishes the final sample before acknowledging
the request. No rendered pixels cross
the worker boundary. `sim.physicsInfo.nativeWorld` and `sim.stepStats.nativeWorld`
identify this path.

### Compatibility and live edits

An unsupported initial plan uses a [Web Worker](../src/sim/worker.ts) inside
Chromium. JavaScript callbacks are an example. Local controllers and distributed machine networks can share a world
with separate task clocks and step-boundary peer links.
Scan history, named traces, external tag images and supported PLC, time,
zone and [flow conditions](native-world.md#ownership) remain in Rust.
All eight flow event kinds work globally and with part or link filters.
Both guided lines and general contact scenes can run in the standalone
worker. They keep their respective recording formats. Control operations,
external tag updates, machine PLC controls, numeric PLC writes and forces stay in Rust. The
contact world handles picking up, freezing, moving and releasing products.
When a spawned product becomes an editor selection, the session keeps
its adopted ID and accepts the associated scene append and pose patches.
The worker checks that the body is still present before recording the edit.
The original scene remains the starting point for replay.

For contact scenes assembled from stock definitions, [live edits](../engine/world/src/contact_scene/edit.rs)
validate changes to barriers, platforms, sensors, operator devices, blade stops,
safety gates, diverters, vision cameras and despawners before
replacing affected bodies. The old and new bounds wake nearby cargo. Existing
cargo and PLC instances remain in place. Guided lines can transfer to full contacts within Rust.

Adding, deleting, moving or resizing any other machine is a [swap](../engine/world/src/contact_scene/swap.rs).
Rust compiles the layout before and after the edit, compares them part by part and replaces only the parts that
differ, which includes a neighbor whose guards changed. Everything else keeps its bodies, cargo and controller
state. A machine that is still there keeps its motor speed, encoder count and feed rhythm where the two layouts
agree, and starts fresh where they do not. A machine that is rebuilt or deleted lets go of what it holds.
Compiling the layout pauses the run for a moment on a large line, so a drag is sent as a preview. The world
applies a preview it can take in place and skips the rest, and the release sends everything the drag changed.

A stacked load, a machine with a stocked magazine, a saved script that adds a setting and a replaced part definition
are swaps too. A machine whose script changed starts again when its memory no longer fits, and the rest of the line
carries on. A stocked machine that changes in place keeps its stock. One that is moved lets the stock go, and it falls.

The script host is still needed when an edit brings in a JavaScript part, or a layout that Rust cannot compile by
itself.
When an operation requires that host during a Rust run, the proxy pauses
at a step boundary and sends the ordered inputs to the shared worker.
The worker restores breakpoint settings at their original steps and samples
edges, holds and zones without reporting earlier hits again. It verifies both
the world and PLC hashes before applying the operation. A partially completed
step request retains its sequence number
and completed count. Replay can take time on long runs. A mismatch stops
the operation.

The [proxy](../src/sim/native.worker.ts) preserves command order and decodes
replies off the editor thread. A little-endian 32-bit length delimits each
message on the native pipes. Replies carry a JSON header followed by binary
pose rows and optional controller memory. The script worker installs
SES before loading part code. Both paths use the same
[editor protocol](../src/sim/protocol.ts).

The [Rust runtime](../engine/runtime/src/lib.rs) owns the live step counter,
elapsed time, catch-up limit, pause and resume, manual step requests, phase
order and publication timing. A [Rust session](../engine/world/src/session.rs)
owns the command queue, recordings and watches. The native worker waits for
commands or the next due tick. The [browser worker](unified-engine.md#browser-worker-selection)
calls the same session through WebAssembly. The desktop publishes live
poses to shared memory while the browser sends them in editor frames.

The [headless factory benchmark](../scripts/native-factory-bench.mjs) opens the
same projects in the Windows executable, the linked browser engine and the
script worker. Both browser paths run in Node. The 500-station reference
runs once with its complete editor program and once with no controller.
The optional `--station-arrays` case places the array and its loop in the
station function block so 500 instances can share one compiled body. The
production case also checks that all 200 loads move.

The [Rust PLC scheduler](../engine/runtime/src/plc.rs) owns the controller
clocks, priority ordering, edge sampling, catch-up limits and overrun counts.
The browser instantiates the same scheduler in Wasm. The shared
[task timeline](../engine/runtime/src/plc/timeline.rs) tracks each task's
elapsed time and last trigger sample. An edit transfers these separately
from program memory. The desktop host attaches the candidate modules in
Wasmtime before switching at a scan boundary. If compilation or attachment
fails, the previous controller continues running.

The [shared compiler](plc-typed-storage.md#shared-rust-compiler-passes) uses
Rust passes for lexing, parsing, project and scope binding, dependency
tracking, type and argument checks, storage layout, diagram lowering
and Wasm generation. For supported Structured Text, Rust can
[compile a complete program](plc-typed-storage.md#building-a-controller-from-source)
and run it in the standalone Wasmtime host. The editor and simulation
each have a native compiler instance in a separate process. For the
configured palletizer, Rust lowers the ladder, checks the ST blocks and
controller connections, lays out memory and writes the scan modules in one
build. The standalone scanner runs this program without the simulation.
Use `npm run native:headless:verify` to exercise sensors and part behavior too.
The [editor service](../apps/native/headless/src/program.rs) uses a separate
instance of the Rust worker. A worker of the page forwards requests to
the program endpoint on the shell's loopback server. It sends one snapshot
and then revisioned UTF-16 replacements. Closing the page releases the
session. An invalid edit cannot change a running controller.

For an image built directly from source, the first force requests
instrumented bodies from the same compiler. A force updates held values
without reserving a second controller or losing its state. Both targets
use UTF-16 offsets for errors returned by the Rust diagnostic query.

The Rust compiler and the editor import the same
[motion block declarations](../engine/plc-compiler/src/motion.st).
The [Rust motion channel](../engine/axis/src/channel.rs) samples each
axis at the task time. The [native host](../engine/plc-host/src/motion.rs)
and [browser Wasm binding](../src/plc/motionChannels.ts) share each controller's
command queues between ordinary and forced entries. A local checkpoint
preserves the active plans and queued commands. A restart clears them.

The page builds a syntax tree for source tools. The browser binds each
compiled scan module to its controller's Wasm memory. Editing a program
or changing a part requires no Rust build. The [edit benchmark](plc-typed-storage.md#execution-host-and-online-changes)
separates compiler work from the time until a diagnostic appears in the editor.

The [Rust PLC binding](../engine/world/src/plc.rs) resolves port names and
typed array elements to controller offsets and [signal slots](../engine/world/src/bus.rs).
The [transfer plan](../engine/runtime/src/plc_io.rs) borrows the numeric
columns and the controller's Wasm memory during each exchange. Text uses
[bounded slots](../engine/world/src/plc/text.rs). The [task emitter](../engine/plc-compiler/src/task_emit.rs)
generates dispatch and configured connections. The script worker
binds local links through [compiled port operations](../src/plc/link/portBindings.ts).
Remote controllers have separate images.

The [Rust replay driver](../engine/recording/src/plan.rs) sequences inputs,
ticks and checks. The recording panel opens a separate
[review process](../apps/native/headless/src/worker/review.rs) for supported
scenes. The [shared cursor](../engine/world/src/review.rs) retains the solver
for forward seeks, replays earlier requests from the initial world and
validates through the checkpoint after the requested sample. A rejected sample
never replaces the editor view. Branches have their own world and controller.
Unsupported recordings use a [replay worker](../src/sim/replay.worker.ts)
inside Chromium.

The [factory world](../engine/world/src/lib.rs) retains its solver and device
state across steps. The [component compiler](../engine/components/) resolves
the drive, actuator, interlock and signal definitions used by both targets.

The shared [physics plan](unified-engine.md#project-physics) starts a
compatible line with the [native conveyor solver](guided-physics.md#native-execution).
An edit or interaction requiring general contacts transfers the current
cargo poses, velocities, device state and flow history to the contact world.

The native contact and rigid crates disable the standard library features
of Parry and glam to keep the principal-axis calculation on libm. With
platform trigonometry, an asymmetric pallet responded differently to the
same torque on Windows and Wasm. The resulting orientation difference was
visible in the world hash after the first second. The [contact scene tests](../apps/native/headless/contact-scene.test.mjs)
compare the native worker with browser physics on shared placements.

## Sharing cargo and machine motion

The [motion layout](world-motion.md) separates body IDs, pose rows, render
slots and visual offsets. At publication the [motion publisher](../apps/native/src/world_motion.rs)
copies cargo positions and quaternions into a [Windows file mapping](../apps/native/src/ring.rs)
shared with the render thread. Each of 32 slots holds up to 16,384 rigid bodies,
4,096 machine links and 4,096 sensor distances with packed target colors.
The [world](../engine/world/src/presentation.rs) reuses
the poses solved for physics. For a joint-driven visual rig with no bodies,
such as the arm before its first grip, it runs the shared resolver when the
inputs change. An upright mobile rig uses the same live base translation and
yaw as the editor, including when the last solved pose predates the drive.
Link positions and quaternions keep double precision.

The editor still receives simulation data for tools, recording and PLC monitors.
It binds its resident mesh rows to the solver's link ranges when either order
changes. A draw can then reference one publication ID and supply only the
changed row indices, scale adjustments and any unmapped poses. This saves
the return trip for mapped poses. A synchronous pick can also use a cargo
reference. Copied frames, recordings and hand-posed machines use editor poses.

The writer skips a busy slot. If a snapshot is unavailable or too large,
the editor sends pose columns directly. Before applying any edits in a batch
the [viewport](../apps/native/src/viewport.rs) locks the slot and checks
its ID. If the slot has expired, the [port](../src/render/wgpu/native.ts)
retries the ordered batch with the original pose values. The solver can keep
stepping when rendering falls behind.

### Independent presentation during Play

On a stable camera, the [scene table](../src/render/scene/table.ts) checks
that the native bindings cover every pending motion change. The editor can
then leave those changes queued. The [render thread](../apps/native/src/viewport/follow.rs)
wakes on a motion event, a display deadline or an editor command. On Linux and
macOS a page paint also wakes it, unless a scene frame is already due. That frame
then shows the paint, so the two share one present. It skips
unchanged samples and releases the slot before acquiring a swapchain image.
It checks again after acquisition and can interpolate between adjacent samples
at the monitor rate. The editor renews the bindings after 250 ms of continuous
motion. A change to the camera, highlight, overlay, geometry or an unsupported
pose flushes the pending changes immediately. An idle editor with no live run
has no periodic draw timer. See [factory timing and limits](factory-world.md)
and [scene preparation](native-loading.md).

- Rigid wrapping sleeves share the pallet's motion binding. Diagonal
  attachments have three scale components per row and a separate list of
  nonzero translations. Rotated attachments keep their full matrices.
- The [roller banks](../apps/native/src/viewport/rollers.rs) retain an angle
  and signed angular velocity per bank. Rust evaluates each angle relative
  to the simulation time of the last drive change. A new conveyor speed
  starts a new playback stream without replacing the mesh bindings.
- [Sensor beams](../apps/native/src/viewport/beams.rs) use the same hit
  distances and target colors as the controller. Fixed sensors bind a
  world-space ray. Moving sensors bind the link index, local direction and
  scaled lens offset. Rust reads the link and hit from the same slot, then
  updates only the beams whose readings or mounts changed.
- The transform gizmo binds its overlay word range, baked world centre and
  tracked cargo rows (`op 49`). Between editor frames Rust projects the
  displayed cargo displacement through the displayed camera and shifts only
  that overlay slice in screen space, leaving other overlays untouched.

On the first independent draw Rust retains the complete pose sample the editor
last submitted. It restores that sample before the next edit or pick because
the editor can omit unchanged rows and rotations. The retained sample survives
slot reuse. If the baseline has already expired, Rust waits for an editor draw.
Pause, stop, a breakpoint, a pending retry or a change of layout suspends
independent motion. A replacement gets a new layout ID even at equal body count.

The belt shader uses the last published speeds. New meshes and bindings,
tilted mobile bases, sensors without a matching link, deforming shells, film
webs, tool compression, lights and other overlays wait for the editor. A rig
layout exceeding the limit or containing duplicate part IDs uses ordinary
editor draws. The simulation runs in its worker process. The editor resolves
part expressions, mesh identities and texture bindings. The [renderer](../engine/renderer/src/scene/compile.rs)
builds draw ranges and bounds from the same mesh-local input on both targets.

## Verification

The [desktop comparison](../e2e/verify-native-editor.mjs) with `--simulation`
requires the standalone worker on Windows and the Wasm engine in the browser.
It checks the palletizer at each simulated second for 90 seconds, compares
the views at 30 seconds and verifies a recording seek. It also blocks the
page for 400 ms during robot motion and repeats the stall while paused.
After the 90-second run the test sends an external tag and starts a watch.
Both must keep the native world running. The [handoff check](../e2e/probes/world-handoff.mjs)
then enables a stall breakpoint and tips an authored case. The native
worker must stop on the first step and identify the case. A hot reload
then transfers to the script worker. The gate checks every saved
world and PLC checkpoint and the order of the intervening inputs.
The [project test](../e2e/verify-native-project.mjs)
opens Jam Detection, checks that its guided solver remains active and
compares the first 120 steps with the CLI. After reloading it runs the
[same I/O test](../e2e/probes/world-bus.mjs) as the browser through the
desktop simulation worker. The OIP Script project uses 10,000 inputs and
10,000 outputs, first as arrays and then as individual scalar ports.
The test forces and releases the last cell, checks its feedback and
verifies that the first cell keeps switching on each scan.

For the browser, run `node e2e/verify-linked-world.mjs --production` after
`npm run build`. Run `node e2e/verify-oip-inspector.mjs --production` to
check array wiring, search and edits in the same built editor. Omit
`--production` on either command for the Vite development server.

Node can also run the [pipe test](../apps/native/headless/worker.test.mjs)
without a window after a Windows release build. It checks the binary pose
rows, PLC counters, pause, inspection, operator input and recording cutoff.

The [headless comparison](../scripts/native-world.mjs) runs the palletizer
and compares world and PLC checkpoints with Wasm. A second run operates
the Start, Stop, emergency stop and gate controls. The [guided test](../apps/native/headless/guided.test.mjs)
compares conveyor edits in both builds and checks that a mismatched
signature or unsupported parameter requests a new plan.

```sh
npm run native:build
npm run native:headless:verify
node --test apps/native/headless/guided.test.mjs apps/native/headless/worker.test.mjs
node e2e/verify-native-editor.mjs --simulation
node e2e/verify-native-project.mjs
cargo test --manifest-path engine/Cargo.toml --locked -p oip-runtime
```

Use `node e2e/verify-native-editor.mjs --simulation` to compare both editors
without the orbit and interaction tests. It writes separate results under
`e2e/out/native/simulation/`. Set `OIP_NATIVE_EXE` to select another staged
executable and its adjacent runtime. The full comparison also includes this
run. Both editors run the PLC on the simulation worker. The browser check
selects `plcthread=0` for that comparison.

The controlled run pauses on Play and advances to 1, 30 and 90 simulated
seconds. The first interval includes startup in wall time. Worker step time
excludes PLC scans, which have their own timer. Native physics time covers
the contact step inside the worker timer. The harness captures the viewport
while paused at 30 seconds, outside the timed intervals. In `native.json`, `nativePublications`
counts snapshots the solver wrote during each interval. `sharedDraws` counts
updates the renderer accepted through the mapping since startup. The
uninterrupted Play sample measures drawing and simulation progress at normal speed.

A separate native Play run seeks to 53 seconds, requires a native presentation
during ordinary Play before any intentional delay, then blocks the page's main
thread for 400 ms during motion and again after pause. Camera redraws on either
side acknowledge the render thread's counters. The gate requires independent
draws with changed cargo and link poses during Play and zero during pause.
The deliberate stalls are outside the timed runs.

The [window check](../e2e/verify-native-composition.mjs) starts an offscreen
Windows process at 100% and 125% display scale. It compares the composited
client area to a native diagnostic image before and after a real Win32 resize.
The fraction of matching pixels includes areas covered by React. The project
menu, palette and settings dialog are captured separately. A middle-button drag
crosses the viewport edge into the tree and checks pointer capture and release.
The test also holds a dock's splitter and folds the dock away, and requires scene in its place. The last
run draws the interface with the processor and takes the GPU device away.
The test-only profile, first-present marker and PNGs stay under `e2e/out/`.

Three more tests cover what the app does for Chromium. The
[input check](../e2e/verify-native-input.mjs) posts window messages at both scales and reads what the page saw:
keys, text, the mouse, cursors, wheels, tooltips, lists, the eyedropper, drags, the pointer lock, fullscreen,
links, panels, downloads, a folder to import, shortcuts, focus and minimizing. The [recovery check](../e2e/verify-native-recovery.mjs)
takes the GPU device away, opens a panel in its own window and stops the page's
process twice. The first time the editor loads again with its work, the second time the app ends
with a message. The [quiet check](../e2e/verify-native-quiet.mjs) is described [above](#chromium).

With `--bench <folder>` the app opens out of sight with a fresh profile in that
folder. Its message boxes are answered without being shown, downloads go to `<folder>/downloads`, and
`<folder>/import` is the folder that someone would pick for an import. Opening or saving a project folder and
choosing a file still open the dialogs of Windows. These variables apply only with `--bench`:

| Variable | Effect |
| --- | --- |
| `OIP_CEF_DEBUG_PORT` | Open Chromium's debugging port, for Playwright. |
| `OIP_CEF_SCALE` | Use this display scale. |
| `OIP_CEF_LANGUAGES` | Use these display languages, such as `de-DE,en-US`. |
| `OIP_CEF_NETLOG` | Write Chromium's network log to this file. |
| `OIP_CEF_SOFTWARE` | Draw the interface with the processor, as on a computer whose GPU Chromium rejects. |

The [comparison](../e2e/verify-native-editor.mjs) serves the executable's own
`dist` to a fresh WebGPU browser. Both editors open the demo and then construct
the same 400-conveyor hall and 500-station line. They wait for asset activity
and the loading cover to clear, check camera poses, viewport resolution,
part, instance and texture counts, compare picked part IDs at matching
screen positions and compare RGB channels. Inspect
`e2e/out/native/index.html` and the JSON files beside it. To regenerate the
page from an existing pair, run `node e2e/verify-native-editor.mjs --compare`.

Each sample uses 32 warm-up ticks followed by 120 measured ticks by default.
Browser CPU covers the editor loop through Wasm submission. Native editor CPU
includes building a request while native render CPU covers processing edits,
encoding and submission, excluding swapchain acquisition and presentation.
Those two threads overlap. Both targets use the renderer's timestamp queries.
The native statistics request waits for the GPU, which can affect pacing.
Presentation intervals measure returns from `present`. Picking includes the
synchronous request. A selection's next animation tick and a native frame
acknowledgement are proxies for responsiveness. Neither measures the time for
pixels to reach the display.

Startup runs from process launch to a settled demo with a new profile.
It includes the automation connection and the platform-specific asset server.
OS file caches and GPU driver caches remain warm between runs. Windows private
bytes cover the host, browser processes and children. The renderer's resource
counters are separate estimates and should not be added to process memory.

Three focused probes check picking, dragging and Play coordination against a
staged release build:

- `node e2e/probes/native-picking.mjs` compares shared-memory and HTTP hit
  ordering, repeat queries and grouped support queries on the palletizer.
- `node e2e/probes/native-drag.mjs` checks live gizmo previews, moved hit
  locations, Escape restore and group undo.
- `node e2e/probes/native-coordination.mjs` measures ten seconds of robot
  motion during Play, writing samples to
  `e2e/out/native-coordination/<run>/coordination.json`. Append `--check-poses`
  to compare diagnostic PNGs for an identical moving arm pose.

## Running compiled PLC programs in Rust

The [PLC binding](../engine/world/src/plc.rs) in `oip-headless.exe`
compiles the controller and loads its scan modules into
[Wasmtime](../engine/plc-host/src/live.rs). Each controller has its own
memory and task clock. The [controller group](../engine/world/src/plc/group.rs)
coordinates stepping and peer signals.

At a release the scheduler latches the input image and applies pending
writes and forces. The task timeline checks trigger state before running
the scheduled body. Observers can sample controller memory after each
release, even when several scans finish between editor frames. A controller
fault identifies the stopped task. The latest outputs reach the [signal
bus](../engine/world/src/bus.rs) for the next parts phase.

The linked browser engine uses the same scheduler with
[browser WebAssembly instances](../src/plc/worldController.ts).
The Chromium script worker can run the PLC on a separate thread.

Run `npm run audit-plc-compiler` on literals or add `-- --generated`
for seeded programs. After `npm run native:headless:build`, add
`-- --wasmtime` to compare the compiler and live controller arenas on
[the two targets](plc-typed-storage.md#compiler-and-execution-audit).
Run [`node --test apps/native/headless/plc.test.mjs`](../apps/native/headless/plc.test.mjs)
to check process images, indexed Watch and multiple controllers.

The [live measurements](native-plc-bench.md) check actual Wasmtime executions
separately from task releases. The 90-second palletizer run has 8,998 of
each, 8,998 input transfers and 5,399 output transfers.

## Orchestration timing on Windows

The headless worker ran 90 simulated seconds of the palletizer four times
per build. The order alternated between pairs. Both builds used the native
contact solver and the same project and PLC. The baseline used the Rust
clock with a TypeScript step loop. Every world and controller checkpoint
matched the original browser recording in all eight runs.

| Median over 5,400 steps | TypeScript step loop | Rust step loop |
| --- | ---: | ---: |
| Start command through final step reply | 3,129 ms | 3,841 ms |
| Range for the same interval | 2,603–3,874 ms | 2,920–6,075 ms |
| Worker step time excluding PLC | 2,347 ms | 2,820 ms |
| Native contact time within worker step time | 938 ms | 1,079 ms |
| PLC scan time | 192 ms | 227 ms |

The new median elapsed time was 23% higher. Other GPU and CPU tests were
active. The contact and PLC timings also varied widely. These measurements
show no speedup and cannot isolate the cost of the scheduler.

An empty contact world measures the minimum cost of the phase calls.
In one Node 24 process, each worker adapter advanced 100 steps per request
with no project logic or frame encoding. Six alternating samples of 40,000
steps after warmup gave median thread CPU times of 0.40 and 2.73 microseconds
per step, respectively. That difference amounts to about 13 ms over 5,400
steps with empty callbacks. It excludes the cost of real part and PLC calls,
process scheduling and rendering.

## Contact timing on Windows

On Node 24.13.0 the 90-second palletizer recording produced the same 90
world and PLC checkpoints on all ten replays. These are wall times in
milliseconds for 5,400 steps, with four measured replays per target.

| Measurement | Wasm median | Native median | Wasm range | Native range |
| --- | ---: | ---: | ---: | ---: |
| Contact step calls | 1,265 | 1,053 | 1,156–1,323 | 917–1,142 |
| Whole replay | 2,730 | 2,636 | 2,521–3,087 | 2,357–2,962 |

The native calls took 17% less time at the median. The difference over
the entire replay was 3.4%, smaller than the variation between runs.
Other work was active on the machine. This comparison includes the cost of
each target's binding and cannot isolate the compiler alone. The two
targets also used the same Wasm component kernel in this test. The
desktop worker uses the native kernel during Play.

## Headless factory measurements

The [factory comparison](native-world.md#factory-measurements) records
project binding, step and process times for each host. Use step time to
compare simulation work and process time to include startup, project import
and shutdown.

## Desktop boundaries

The React editor owns authoring, mesh and material preparation, image
sampling and interaction. Rust owns the render surface, GPU resources,
motion interpolation, fixed-step physics and local PLC execution. See
[native world](native-world.md) for the supported scene and controller
bindings and [native services](native-services.md) for folder permissions,
TCP connections, Live link, MCP and MSIX distribution.

Pop-out panels are blank same-origin pages that the editor fills. Closing the
main window waits for pending project writes. A failed write or a second
close while waiting offers an explicit discard choice. Device loss uses the
editor's restore path. The render thread releases the old composition target,
recreates the device and surface and accepts the latest scene upload without
resetting the simulation.

The [native viewport](../src/render/wgpu/native.ts) renders
[Live link camera frames](live-link.md#cameras) and
[catalog thumbnails](../src/render/wgpu/thumbnails.ts) offscreen.
[Viewport tests](../src/render/wgpu/native.test.ts) check both full captures
and previews restricted to selected rows. WebXR requires the browser.
