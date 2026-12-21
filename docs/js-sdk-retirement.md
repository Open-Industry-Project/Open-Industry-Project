# JavaScript Part SDK Quarantine and Retirement

All shipped catalog parts (`examples/parts/`) and OIP Script examples (`examples/oip-script/`) compile and run in Rust (`engine/world`, both native and WebAssembly) without evaluating JavaScript part code. Legacy `behavior.js` parts remain supported behind explicit quarantine boundaries so they can be removed cleanly without disturbing OIP Script or external controller modules.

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
     - `'controller'`: project attaches an external compiled Wasm PLC controller module (`project.module`).
     - `'diagnostics'`: explicit query flags (`?world=js`, `?plcthread`, `?physicsraw`, `?perfparts`).
     - `'scene'` / `'handoff'`: unsupported scene structure or mid-run edit fallback.

3. **Enforced import boundaries**:
   - `eslint.config.js` bans `src/editor/**` and non-quarantined `src/sim/` OIP/adapter modules from importing `embeddedBehavior`, `legacyJsCompatImpl`, `world`, `worker`, `nativePlan.worker`, `frameWire`, or `cargoWire`.
   - `src/sim/jsSdkQuarantine.test.ts` checks the static import graph, OIP idle-pose and validation parity across all shipped catalog parts, and compatibility routing.

## Separate Seam That Stays After Retirement

External compiled PLC controller modules (`docs/controller-module.md`, `project.module`) are independent of `behavior.js`. They use:

- `src/plc/moduleProgram.ts`, `src/plc/moduleManifest.ts`, `src/plc/moduleWasi.ts`
- `src/sim/plcThread.ts`, `src/sim/plcThreadWire.ts`, `src/sim/plcThreadServer.ts`, `src/sim/plcWorker.ts`
- `CompatibilityReason: 'controller'` in `src/sim/physicsSignature.ts` and `src/sim/nativeWorldSession.ts`

Retiring `behavior.js` must keep external controller modules runnable (either by keeping a lean controller-module bridge to `engine/world` or a minimal host without `embeddedBehavior.ts` / SES part code).

## Remaining Pre-Retirement Work

- **No-code joint/grip/magazine panel (`src/editor/jointPlcControl.ts`)**: Currently generates `definePart({ ... })` JavaScript scripts for rig joints, grippers, and magazines in the Part Editor. Migrate its generator to emit OIP Script (`behavior.oips`) before removing `behavior.js` execution.
- **Archived corpus compatibility (`test-corpus/`)**: `scripts/part-corpus.mjs` and `src/sim/partCorpus.test.ts` replay historical `behavior.js` part snapshots from `test-corpus/`. Decide whether to archive or drop pre-OIP corpus entries in the retirement PR.
- **Standalone CLI / SDK tooling**: `packages/part-sdk/`, `scripts/build-part-sdk.mjs`, and `part.js` bundling in `scripts/build-parts.mjs`.

## Retirement Delete List

Once `jointPlcControl.ts` emits OIP Script and historical `behavior.js` compatibility is dropped:

- **Core sandbox & JS evaluation**:
  - `src/core/parts/partSandbox.ts`, `src/core/lockdownBoot.ts`, `src/core/realmLockdown.ts`, `src/core/determinism.ts`, `src/core/hostCopy.ts`, and `ses` dependency in `package.json`
  - JS evaluation paths in `src/core/parts/partScript.ts` (keep OIP compilation and param resolution)
- **Quarantined JS behavior runtime (`src/sim/`)**:
  - `legacyJsCompat.ts`, `legacyJsCompatImpl.ts`, `embeddedBehavior.ts`
  - `worker.ts`, `replay.worker.ts`, `nativePlan.worker.ts`, `nativeWorldPlan.ts`, `nativeGuided.ts`, `nativeWorldCargo.ts`, `nativeWorldRig.ts`, `world.ts`, `worldTypes.ts`, `worldInit.ts`, `engine.ts`
  - `behaviorBus.ts`, `partExecution.ts`, `partSchedule.ts`, `partSleep.ts`, `partCheckpoint.ts`, `partSignals.ts`, `signalNames.ts`, `compiledReaders.ts`, `commandBatch.ts`, `simulationPlan.ts`, `componentPlan.ts`, `componentReload.ts`, `componentMigration.ts`, `componentSchedule.ts`, `deviceCompiler.ts`, `deviceMachine.ts`, `driveCompiler.ts`, `flexDrive.ts`, `turntableDrive.ts`, `beltControls.ts`, `deckDrive.ts`, `conveyorState.ts`, `fixedFeed.ts`, `magazines.ts`, `jointCommands.ts`, `jointMotion.ts`, `speedRamp.ts`, `travelCount.ts`, `cargoFlow.ts`, `cargoRegistry.ts`, `bodyHolds.ts`, `assemblyBodies.ts`, `assemblyStation.ts`, `rigConveyors.ts`, `lineTransfer.ts`, `frameWire.ts`, `cargoWire.ts`
- **Part SDK package & legacy JS fixtures**:
  - `packages/part-sdk/`, `scripts/build-part-sdk.mjs`, `src/sim/fixtures/**/behavior.js`, JS-only behavior unit tests, and `'javascript'` handling in `physicsSignature.ts` / `nativeWorldSession.ts` / `client.ts`
- **Documentation**:
  - `docs/part-sandbox.md` and the `behavior.js` / Part SDK sections of `docs/part-authoring-guide.md` and `AGENTS.md`
