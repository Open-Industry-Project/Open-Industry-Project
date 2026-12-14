# vendor/

## jolt-physics (a fork of JoltPhysics.js)

`vendor/jolt-physics-1.1.1-oip.19.tgz` is the physics engine the app runs: a build of
[JoltPhysics.js](https://github.com/jrouwe/JoltPhysics.js) (MIT) with additions this project needs, installed through a
`file:` dependency in the root `package.json`. `npm install jolt-physics` from the registry gives upstream's build,
which the app can run but only on its slower JavaScript fallbacks. `vendor/jolt-physics/` holds the unpacked package
files the tarball is made from.

**Source:** upstream commit `c43eabb4c90f4db4cb292f88a0d768efe896c3ca` ("Update to Jolt v5.7.0", three commits after
the `1.1.1` tag; upstream has not tagged a release with Jolt 5.7.0) plus the fourteen patches in
`vendor/jolt-physics-src/`. `node scripts/jolt-src.mjs <dir>` fetches upstream at that commit and applies them as
commits on a branch `oip/1.1.1-jolt-5.7.0`. What the build adds:

- `ConveyorContactListener`, a native contact listener that applies conveyor surface velocity and the running-surface
  and flank gates in C++, keeps a box on a running deck from falling asleep, and has the lower body of a stack take
  the contact as a heavier one, so a load many times the mass of its pallet does not press the pallet into the deck
  (the app feature-detects it and falls back to a JavaScript listener without it);
- `ConveyorSeams`, which has the engine remove the edge between two conveyor bodies that meet at a seam, as it does
  between two faces of one body (the app feature-detects it, and leaves every seam to the listener's gate without it);
- `BodySnapshot`, a batched pose reader that tracks active bodies and records their last movement before sleep;
- a `JoltInterface.Step` that returns the step's `EPhysicsUpdateError` flags, the only sign that a full contact table
  dropped contacts (`src/sim/physicsErrors.ts`), and a temp allocator that takes from malloc what a step needs beyond
  its buffer, where upstream's aborts the process;
- SIMD in the single-threaded builds (upstream enables it only in the multithreaded ones), a build option set in step
  2 below rather than a source change;
- three patches to Jolt itself, kept in the JoltPhysics.js tree under `patches/` with a `patches/README.md` that
  explains them. The CMake build applies them, in order, to the Jolt C++ source it fetches.
  `0001-friction-at-pressure-center.patch`: a body resting on several conveying surfaces is gripped by each in
  proportion to the weight it bears there, taken from a planar pressure field over the overlaps and not from the
  solver's own split of the load, and its sliding and spinning friction share one limit, so a box stalled on a running
  belt pivots off a corner catch. `0002-contact-along-parallel-edges.patch`: two cylinders side by side touch along a
  line, so queued bottles and piled drums do not sink into each other (`src/sim/roundCargo.test.ts`).
  `0003-linear-cast-on-fall.patch`: a body cast along its path (cargo) is also cast when it falls further in a step
  than speculative contacts reach, so a box dropped onto a deck lands on it instead of into it
  (`src/sim/cargoLanding.test.ts`). Bumping the upstream Jolt version means re-checking each against the new solver,
  not just re-applying it.

The patches are source only; the compiled files exist only in this tarball.

| Patch | What it does |
|-------|--------------|
| `0001-OIP-fork-native-conveyor-listener-...` | `ConveyorContactListener`, `BodySnapshot`, a friction patch that 0011 removes, and thread-pool sizing in `CMakeLists.txt` |
| `0002-ConveyorContactListener-gate-conveying-...` | each facet's running-surface normal and the gate on it (`SetSurfaceGateCos`) |
| `0003-ConveyorContactListener-let-a-facet-s-...` | each facet's flow axis and the flank gate (`SetFlankProtectCos`), so a side wall keeps colliding |
| `0004-ConveyorContactListener-let-a-facet-carry-...` | each facet's own surface friction, so a merged deck's members grip as their own conveyors do |
| `0005-ConveyorContactListener-keep-a-body-on-...` | a box riding a running facet is noted in the callback and its sleep test restarted after the step (`SetKeepConveyedAwake`, `KeepConveyedAwake`), so a slow or ramping belt keeps carrying it |
| `0006-Share-a-rider-s-load-over-the-surfaces-...` | the Jolt patch for friction at the center of pressure, `SetFrictionAtPressureCenter`, the seam-edge gate (`SetSeamEdgeGate`: a flat body's corner no longer catches on the next surface's edge, nor does the edge of a body coming onto it off an incline), and a patch step that applies every patch in order |
| `0007-ConveyorSeams-remove-the-edge-between-...` | `ConveyorSeams`: the step's body-against-body collision, replaced for a linked conveyor body so the rider is collided against it and its neighbours into one internal-edge-removing collector |
| `0008-Take-both-ends-of-the-line-where-...` | the Jolt patch for contact along parallel edges |
| `0009-ConveyorContactListener-let-an-arc-...` | an arc facet adds its own linear velocity to its turn, so a deck that turns and climbs drives cargo along the slope at belt speed instead of the horizontal turn alone. A level curve writes zero and is unchanged |
| `0010-ConveyorContactListener-let-the-lower-...` | a resting contact between two dynamic bodies scales the lower body's inverse mass and inertia, so it takes the contact as if it weighed a set multiple of the upper body (`SetStackMassFactor`). 0, the default, changes nothing |
| `0011-Drop-the-coupled-planar-friction-patch-...` | removes the coupled planar friction patch from 0001 (the pressure model's joint limit does its job, and on its own it turned a box riding separate belts), rewrites the pressure model's patch without it, renumbers the Jolt patches, has `JoltInterface.Step` return its `EPhysicsUpdateError` flags, and gives the temp allocator a malloc fallback and a size setting (`JoltSettings.mTempAllocatorSize`) |
| `0012-ConveyorContactListener-measure-the-ghost-gates-lift...` | the ghost gates measure a contact's lift from the running surface its facet declares, and from world +Y where it declares none, so a box landing on a deck tilted past about 11.5 degrees is caught by its speculative contacts instead of sinking into the deck |
| `0013-Cast-a-LinearCast-body-that-falls-further-...` | the third Jolt patch (a linear cast on a fall) and `PhysicsSettings::mLinearCastOnFall` |
| `0014-Track-changed-body-poses-...` | `BodySnapshot.StartTracking` builds the body-to-row index. `FillChanged` refreshes active and newly sleeping rows and returns the changed indices in row order. `StopTracking` detaches the listener before destruction. |

### Changing the engine

Run `node scripts/jolt-src.mjs <dir>` with a folder outside this repo, commit the change there, and export the
series back: `git format-patch -o <this repo>/vendor/jolt-physics-src c43eabb..HEAD` (delete the old patch files
first, so a renamed commit doesn't leave a stale one). Then rebuild and vendor as below. Moving to a newer upstream
means changing `BASE` and `COMMIT` in the script and rebasing the series onto it.

### Rebuilding

You need [Emscripten](https://emscripten.org/) (emsdk), CMake and Ninja; the fork builds on Linux, macOS or Windows.
Use the emsdk version upstream's `ci/install-emsdk.sh` names (6.0.13 for this base): upstream's build no longer
carries its workarounds for older ones.

1. `node scripts/jolt-src.mjs <dir>`, then work in `<dir>`. With emsdk installed but not activated, pass
   `-DCMAKE_TOOLCHAIN_FILE=<emsdk>/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake` to both configures.
2. Build the single-threaded flavours with SIMD:
   ```sh
   cmake -G Ninja -B Build/Distribution/ST-SIMD -DENABLE_SIMD=ON -DCMAKE_BUILD_TYPE=Distribution
   cmake --build Build/Distribution/ST-SIMD --target jolt-wasm jolt-wasm-compat
   ```
   (The asm.js target can't take `-msimd128`, so it is skipped.)
3. Build the multithreaded flavours:
   ```sh
   cmake -G Ninja -B Build/Distribution/MT -DENABLE_MULTI_THREADING=ON -DENABLE_SIMD=ON -DCMAKE_BUILD_TYPE=Distribution
   cmake --build Build/Distribution/MT
   ```
   Upstream's `build.sh` also generates the `.d.ts` wrappers; when building with CMake directly, carry them over from
   the current `vendor/jolt-physics/`.
4. Copy the fork's `dist/` into `vendor/jolt-physics/`, bump `version` in `vendor/jolt-physics/package.json` to the
   next `-oip.N` on upstream's version, and run `npm pack` in that folder.
5. Move the new tarball to `vendor/`, point the `jolt-physics` dependency in the root `package.json` at it, run
   `npm install`, and update the version named in `THIRD_PARTY_NOTICES.md` and `vendor/jolt-physics/README.md`.
   Point the dependency at the tarball, never at the folder: a `file:` folder is symlinked, which breaks vite's
   dependency pre-bundling.

The wasm link step does not depend on the Jolt library, so a build that only changes a Jolt patch recompiles it and
leaves the old `dist/` in place. Empty `dist/` first, and check that the `.wasm` hash changed.

### Checking a new build

Conveyor transport is friction, so any engine change has to re-prove it:

```sh
npm test                                                     # includes src/sim/mtDeterminism.test.ts (ST vs MT)
npm run test-project -- examples/projects/start-stop-motor
node e2e/verify-jolt-friction-carry.mjs                      # carry speed, seams, inclines, static hold, in a browser
npm run bench-sim -- examples/projects/start-stop-motor      # the fingerprint must not move
```

The node unit tests run the `wasm-compat` flavour; the browser worker runs `wasm` (SIMD), which only the e2e script
exercises.
