# Factory simulation checks

The [headless executable](native-world.md) runs the Rust factory with no display, editor, IPC or wall-clock pacing. Each pair of native processes reads the same exported world. Native and Wasm equivalence checks use separate hosts. A world hash includes the step number, so a new hash alone cannot prove that cargo moved.

## Reproduce the comparison

Keep the first executable before rebuilding. In PowerShell at the repository root, run these commands with the release build available.

```powershell
$target = 'apps/native/target'
$bench = "$target/factory-bench"
$exe = "$target/release/oip-headless.exe"
Copy-Item -LiteralPath $exe -Destination "$target/before.exe"
node scripts/native-world.mjs --verify --exe $exe --steps 5400 --out "$bench/palletizer.world.json"
node scripts/native-factory-bench.mjs 4 2 --world
node scripts/bench-factory/stress-worlds.mjs --verify $exe
```

The [factory benchmark](../scripts/native-factory-bench.mjs) prepares the warehouse, production line and 500-station reference factory with and without its PLC. The [stress exporter](../scripts/bench-factory/stress-worlds.mjs) adds three plans. Each large reference tile has 5,000 belts and 5,000 eyes. The 100,000-part case combines ten tiles with independent IDs and I/O names. These idle cases use the guided solver with the controller disconnected to measure the cost of settled parts.

The accumulating line has 500 lanes of ten roller conveyors and ten sensors. Each lane holds five cartons near an opposing drive. It runs general contacts and a local PLC with a 10 ms scan period. Export uses standalone ports, which need no editor watch table. The optional `--verify` argument runs four seconds in the supplied executable and the browser engine in Node. It compares every one-second checkpoint and checks that the cartons stay on the conveyors and accumulate.

Rebuild the changed executable using `npm run native:headless:build`. Keep the plans identical for a runtime comparison. Regenerate them for separate binding and Wasm parity checks.

```powershell
$compare = 'scripts/bench-factory/compare-worlds.mjs'
node $compare "$target/before.exe" $exe "$bench/palletizer.world.json" --steps 5400
node $compare "$target/before.exe" $exe "$bench/dense.world.json" "$bench/factory.world.json" "$bench/production.world.json"
node $compare "$target/before.exe" $exe "$bench/reference10000.world.json" "$bench/queue10000.world.json"
```

The [comparison](../scripts/bench-factory/compare-worlds.mjs) alternates which executable starts first, discards one warm-up pair, and prints one JSON record per plan with all samples and median timings. It checks every one-second world and PLC fingerprint, the final partial interval, total scans, product count, physics backend and simulation rate. For one large trial use `& $exe --world "$bench/guided100000.world.json" --steps 240` with each executable and compare `checks` separately.

## Reading the measurements

The Ryzen 7 PRO 8840HS Windows host ran 60 Hz simulation. The palletizer ran 5,400 steps and each factory ran 240. Load includes reading the file, world construction and PLC compilation. Time per tick is `(totalMs + plcTotalMs) / steps`. It includes the PLC and excludes checkpoint hashing. The guided worlds each integrated once and reused the settled result. Process timing additionally includes startup, shutdown, hashing and JSON output. Working set is a separate Windows sample of `PeakWorkingSet64` polled at roughly 5 ms intervals while the process is alive. A process can exit before the last sample. These numbers exclude the exporter, renderer and authoring shell.

| Plan | Load ms before / after | ms per tick before / after | Process ms before / after | Peak working set MiB before / after |
| --- | ---: | ---: | ---: | ---: |
| Palletizer | 45.7 / 53.0 | 0.319 / 0.315 | 1,837 / 1,828 | 29.5 / 28.9 |
| 400 conveyors | 9.14 / 8.74 | 0.00115 / 0.00113 | 20.6 / 19.4 | 12.2 / 6.9 |
| 1,000 parts, guided | 20.9 / 14.5 | 0.00619 / 0.00595 | 35.7 / 27.8 | 17.4 / 14.5 |
| 1,000 parts, 200 loads and PLC | 64.8 / 66.0 | 0.504 / 0.469 | 215 / 208 | 47.0 / 46.3 |
| 10,000 parts, guided | 522 / 143 | 0.0800 / 0.0801 | 578 / 205 | 135.9 / 90.7 |
| 10,000 accumulating, 2,500 loads and PLC | 666 / 800 | 22.66 / 15.01 | 6,454 / 4,621 | 401.9 / 398.9 |
| 100,000 parts, guided, single trial | 384,531 / 2,285 | 19.35 / 1.39 | — | 1,174.9 / 829.2 |

Timings are medians of three alternating pairs except for the single 100,000-part run.
Working sets come from one separate run per build. All 90 palletizer checkpoints
and four per factory matched between builds, including PLC state where present.
The large guided trial ran under heavy contention and the old process exceeded
the comparison script's five-minute timeout. Its timings are descriptive only.
Guided setup benefits from resolving part IDs once. The accumulating line avoids
repeated cargo radius scans and uses the contact solver's changed rows.

The load regressions prompted a second run of ten alternating pairs with
`--steps 2 --pairs 10` to isolate construction. The medians were 37.4 / 38.8 ms
for the palletizer, 62.7 / 62.6 ms for production and 590 / 593 ms for accumulation.
The earlier 134 ms accumulation difference did not repeat. A two-step run
includes the first PLC scan. It cannot characterize steady-state throughput.
