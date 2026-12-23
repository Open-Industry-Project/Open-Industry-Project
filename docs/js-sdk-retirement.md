# JavaScript Part SDK Quarantine and Retirement

All shipped catalog parts (`examples/parts/`) and OIP Script examples (`examples/oip-script/`) compile and run in Rust (`engine/world`, both native and WebAssembly) without evaluating JavaScript part code. Legacy `behavior.js` parts remain supported behind explicit quarantine boundaries so they can be removed cleanly without disturbing OIP Script or external controller modules.

Support for `behavior.js` parts ends on **February 1, 2027** (`JS_PARTS_END` in `src/core/parts/oipSource.ts`, which the app's warnings show). The work under [Remaining Pre-Retirement Work](#remaining-pre-retirement-work) has to be done by then.

## Quarantine Boundary

1. **Part validation and idle poses (`src/sim/legacyJsCompat.ts`)**:
   - OIP Script validation runs in `src/sim/validateOipPart.ts` and shared rig/manifest checks live in `src/sim/validatePartCore.ts`.
   - OIP Script stopped-scene idle poses and live Use previews run in `src/sim/oipIdleRuntime.ts` directly against the Rust-backed component, servo, robot, and turntable kernels.
   - Legacy `behavior.js` validation and idle previews load lazily through `src/sim/legacyJsCompat.ts` -> `src/sim/legacyJsCompatImpl.ts` -> `src/sim/embeddedBehavior.ts`. Browser builds keep `embeddedBehavior.ts` and the legacy JS behavior runtime out of the first-frame bundle.
   - Editor async entry points (`projectData.ts`, `projectArchive.ts`, `partFile.ts`, `packageSource.ts`, `partShelf.ts`, `projectFolderSync.ts`, `projectFolderLink.ts`, `desktopProjectBridge.ts`, `projectFile.ts`, `machineFile.ts`, `partAuthoring.ts`, `partTools.ts`, `useSessions.ts`, `pilot.ts`, `controller.ts`) call `prepareLegacyJsCompat()` or `prepareFolderLegacyJs()` only when encountering a `behavior.js` part or opening the no-code joint panel.

2. **Simulation worker routing (`src/sim/physicsSignature.ts`, `src/sim/nativeWorldSession.ts`, `src/sim/client.ts`)**:
   - `SimClient` runs OIP scenes in `src/sim/native.worker.ts` (backed by `engine/world` Wasm via `src/sim/webWorld.ts` in the browser, or `oip-headless.exe` on desktop).
   - Thin wire decoders (`src/sim/frameDecode.ts`, `src/sim/cargoDecode.ts`) and shared types (`src/sim/behaviorTypes.ts`) are independent of `SimWorld` and `embeddedBehavior.ts`.
   - `CompatibilityReason` separates why a session uses `src/sim/worker.ts`:
     - `'javascript'`: scene places a `behavior.js` part.
     - `'controller'`: project attaches a [controller module](controller-module.md#where-it-runs) on a page that is not cross-origin isolated.
     - `'diagnostics'`: explicit query flags (`?world=js`, `?plcthread`, `?physicsraw`, `?perfparts`).
     - `'scene'` / `'handoff'`: unsupported scene structure or mid-run edit fallback.

3. **Enforced import boundaries**:
   - `eslint.config.js` bans `src/editor/**` and non-quarantined `src/sim/` OIP/adapter modules from importing `embeddedBehavior`, `legacyJsCompatImpl`, `world`, `worker`, `nativePlan.worker`, `frameWire`, or `cargoWire`.
   - `src/sim/jsSdkQuarantine.test.ts` checks the static import graph, OIP idle-pose and validation parity across all shipped catalog parts, and compatibility routing.

## No-code Part Editor controls

`src/editor/jointPlcControl.ts` writes OIP Script for every PLC control mode: `positionDrive` for a joint with limits, `servoDrive` for one that spins, `gripper` and `magazine`. A saved part may still hold a JavaScript script an older version of the panel wrote. It runs in compatibility mode until a panel control or a node it drives is changed, which writes the script again as OIP Script with the same params. Reading its `// oip-panel` line needs no JavaScript, so that conversion can outlive the JavaScript runtime.

## Imported robots

The URDF import (`src/core/robot/robotPart.ts`) writes OIP Script: `controller robot { ... }` names the arm's joints, gripper, lamp, tool and hand. A robot saved with the JavaScript the import used to write is converted where stored parts are read (`src/core/robot/savedRobot.ts`, called by `upgradeStoredPackage`, the project folder reader, part files, folder imports and the parts shelf). The converter reads the declaration and parameters as JSON from the generated text and never runs it, so it can outlive the JavaScript runtime. A project folder keeps its `behavior.js` until the part is edited in the app. A script edited by hand does not match and stays JavaScript.

## Catalog parts in older projects

An unedited copy of a catalog part that shipped as JavaScript is replaced with today's version when its project is read ([part sources](part-sources.md#catalog-parts-saved-as-javascript)). The table of fingerprints outlives the recordings it is made from. The retired stacking bin (`oip.klt-bin`), drum, IBC tote and tote have no part to give way to, so `savedRobot.ts` writes their scripts as OIP Script.

## Separate Seam That Stays After Retirement

External compiled PLC controller modules (`docs/controller-module.md`, `project.module`) are independent of `behavior.js` and run in the Rust world. These stay:

- `engine/plc-host/src/module.rs` and `engine/world/src/plc/module.rs`: the host and the controller
- `src/plc/moduleHost.ts`, `moduleRunner.ts`, `module.worker.ts`, `moduleImports.ts`, `moduleWasi.ts`: the browser's thread for a module
- `src/plc/moduleManifest.ts`, `moduleWire.ts`: what the editor reads of a module without running it

The script worker still runs a module in the cases [listed there](controller-module.md#where-it-runs). Once JavaScript parts are gone, the Node test runner is the one that needs a replacement: a module there can run in `oip-headless`, or on a Node worker behind `ModuleHostOptions.spawn`. These can then go with the script worker:

- `src/plc/moduleSchedule.ts`, and `moduleProgram.ts` except what `check-module` and the parity test use
- the module cases of `src/sim/plcThread.ts`, `plcThreadWire.ts`, `plcThreadServer.ts`, `plcWorker.ts`, `plcGroup.ts` and `worker.ts`
- the `'controller'` cut in `src/sim/runLog.ts` and the step counter that watches a test's module in `src/editor/project/projectTestsRun.ts`

## Remaining Pre-Retirement Work

- **Live rooms**: a room that already holds JavaScript catalog parts keeps them. They are not replaced in place: opening the project and sharing it again starts a room with today's parts. Say so in the retirement notice.
- **Standalone CLI / SDK tooling**: `packages/part-sdk/`, `scripts/build-part-sdk.mjs`, and `part.js` bundling in `scripts/build-parts.mjs`.

## Retirement Delete List

Once historical `behavior.js` compatibility is dropped:

- **Core sandbox & JS evaluation**:
  - `src/core/parts/partSandbox.ts`, `src/core/lockdownBoot.ts`, `src/core/realmLockdown.ts`, `src/core/determinism.ts`, `src/core/hostCopy.ts`, and `ses` dependency in `package.json`
  - JS evaluation paths in `src/core/parts/partScript.ts` (keep OIP compilation and param resolution)
- **Quarantined JS behavior runtime (`src/sim/`)**:
  - `legacyJsCompat.ts`, `legacyJsCompatImpl.ts`, `embeddedBehavior.ts`
  - `worker.ts`, `replay.worker.ts`, `nativePlan.worker.ts`, `nativeWorldPlan.ts`, `nativeGuided.ts`, `nativeWorldCargo.ts`, `nativeWorldRig.ts`, `world.ts`, `worldTypes.ts`, `worldInit.ts`, `engine.ts`
  - `behaviorBus.ts`, `partExecution.ts`, `partSchedule.ts`, `partSleep.ts`, `partCheckpoint.ts`, `partSignals.ts`, `signalNames.ts`, `compiledReaders.ts`, `commandBatch.ts`, `simulationPlan.ts`, `componentPlan.ts`, `componentReload.ts`, `componentMigration.ts`, `componentSchedule.ts`, `deviceCompiler.ts`, `deviceMachine.ts`, `driveCompiler.ts`, `flexDrive.ts`, `turntableDrive.ts`, `beltControls.ts`, `deckDrive.ts`, `conveyorState.ts`, `fixedFeed.ts`, `magazines.ts`, `jointCommands.ts`, `jointMotion.ts`, `speedRamp.ts`, `travelCount.ts`, `cargoFlow.ts`, `cargoRegistry.ts`, `bodyHolds.ts`, `assemblyBodies.ts`, `assemblyStation.ts`, `rigConveyors.ts`, `lineTransfer.ts`, `frameWire.ts`, `cargoWire.ts`
- **Recorded JavaScript parts (`test-corpus/`)**:
  - Every package in `test-corpus/parts/` whose `behavior` is JavaScript, with its entries in `behaviour.json` and `contact-positions.json`. They leave in the same change as the runtime that replays them. The OIP Script recordings stay, append-only.
  - The readers of those packages: `archivedPart` and `archivedBehavior` in `src/sim/shippedParts.node.ts` with the tests that call them, and the comparisons in `src/sim/simulationPlan.test.ts` and `scripts/verify-engine/signals.test.ts`.
  - The check in `src/sim/shippedJsParts.test.ts` that rebuilds `shippedJsParts.generated.ts`. The table is kept as it is from then on.
  - The append-only rule in `docs/part-sources.md`, `AGENTS.md` and `scripts/part-corpus.mjs` needs this exception stated.
- **Part SDK package & legacy JS fixtures**:
  - `packages/part-sdk/`, `scripts/build-part-sdk.mjs`, `src/sim/fixtures/**/behavior.js`, JS-only behavior unit tests, and `'javascript'` handling in `physicsSignature.ts` / `nativeWorldSession.ts` / `client.ts`
- **Documentation**:
  - `docs/part-sandbox.md` and the `behavior.js` / Part SDK sections of `docs/part-authoring-guide.md` and `AGENTS.md`
