# Two-platform pallet scale

Import [the part folder](../examples/oip-script/pallet-scale) and place its
origin on the floor. The [manifest](../examples/oip-script/pallet-scale/manifest.json)
defines two stationary steel tread plates with a 20 mm gap. Each plate is a
solid box with its own load cell. Their tops are 150 mm above the origin.
Left is local −X and right is +X. Center the pallet between the yellow marks
with its long side along X. Keep other supports clear of the pallet.

The [OIP Script](../examples/oip-script/pallet-scale/behavior.oips) draws the
bases, feet and alignment marks. It reads both cells, checks stability and
decides when to release. Each placement has its own measurement window.

## PLC inputs

| Tag | Type | Reading |
| --- | --- | --- |
| `LeftKg`, `RightKg` | REAL | Load on each plate for this decision |
| `TotalKg` | REAL | Sum, including the pallet |
| `ImbalanceKg` | REAL | Absolute difference between plates |
| `Stable` | BOOL | Both plates have steady support |
| `ReleasePermit` | BOOL | Stable and within the imbalance limit |
| `RawLeftKg`, `RawRightKg` | REAL | Latest physical readings, one step ahead of the other tags |

Each deck must carry at least 0.1 kg. Both readings must remain within
0.05 kg of their respective first samples for `settle` seconds (default 0.25).
A change beyond that band restarts the window for both sides, even if the
total stays constant. Loss of support on either side clears the window.
An empty scale never qualifies. The permit follows the current decision
and clears without a reset command.

The example allows a difference of up to 3 kg inclusive. Change `kg <= 3`
in `withinLimit` to set a different limit. In a running linked project,
save just the script or send the full replacement through
[`reloadPackage`](core-api.md#reload-oip-script-in-a-linked-run).
The new comparison applies to the existing window on the next step.
Core records the edit in the run. Save the source separately to keep it.

Local logic reads the preceding step's outputs with `previous`. If both raw
readings drop to zero on step N, the aligned weights and permit clear on
N+1. The example PLC sees that on N+2 at 100 Hz. Bind distinct, nonempty
tags for both raw readings. Use the aligned weights with the permit.

The [scale model](../engine/cargo-geometry/src/scale.rs) estimates support
forces from contacts and stack motion. A landing can produce a peak. The
two cells alone cannot distinguish a single bridging pallet from two
separate loads or detect weight carried by an outside support.

## Run the checks

From the repository root, run

```sh
npm run check-part -- examples/oip-script/pallet-scale --test examples/oip-script/pallet-scale/sequence.json
node scripts/verify-engine/palletScale.mjs --save
node scripts/verify-engine/palletScaleAllocations.mjs
```

The [station test](../scripts/verify-engine/palletScale.mjs) uses the linked
Core API. It checks empty and single-deck loads, a centered 17 kg pallet
and a 10 kg case at ±0.30 m on a 20 kg pallet. The PLC observes the permit
and counts permitted scans. The test compares a live 3 to 12 kg change
with an unchanged checkpoint branch, mirrors the case, restores the 3 kg
limit, unloads and reloads. It checks world and PLC hashes on Wasm and
native replay. Core inspection omits the active body count, so the test
also plays the same inputs through the live Wasm session and verifies the
checkpoints and `stepStats.active`.

With `--save`, open `centered.oip` or `station.oip` in
`.bench-sim/pallet-scale/` and press Play. Each archive includes a test
of its original limits. The same directory holds the edited Core recording
in `recording.json` and local measurements in `results.json`.
Use `--wasm-only` on the station test to skip native replay. Both scripts
build missing native examples and accept `--build` to refresh them.

Timings exclude project setup, restore, frame reads and replay. Source
replacement excludes the following step. Single-step requests include
inspection. The 100-step batches amortize one inspection across each batch.
The separate [allocation test](../scripts/verify-engine/palletScaleAllocations.mjs)
uses the native sorter's simulation-thread counter and its PLC. It keeps
the same stack and colliders, substituting a constant settled reading for
each disabled cell. It checks equal endpoint readings and native/Wasm
hashes for each configuration. Counts cover allocator calls on that thread
over 1,000 steps after 101 warmup steps. The script saves them in
`.bench-sim/pallet-scale/allocations.json`.
