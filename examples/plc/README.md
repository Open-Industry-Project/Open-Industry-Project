# Run a PLC example

## Follow a parcel through four languages

Open [parcel-route.st](parcel-route.st) in an empty project and press **Play**. In the organizer, inspect
`Weigh` for the ST calculation, `Scale` for the FBD box and its second output, `Route` for the ladder
rungs, and `Tally` for the SFC steps. The main ST body runs the blocks in that order each scan.

In **Watch**, the first 750 g parcel leaves 50 g of margin. `Forward` is true and `Passed` stays at 1.
Write `FALSE` to `Present`, set `Weight` to 850 and set `Present` back to `TRUE`. The margin drops
to −50, `Reject` becomes true and `Diverted` reaches 1. Holding a parcel on the scale counts it only once.
Export **PLCopen XML** to keep all three diagrams editable.

## Check a batch of parcels

Open [parcel-check.st](parcel-check.st) in the PLC panel of an empty project and press **Play**.
Every 10 ms the scale sends three weights to the sorter. Two exceed the configured 800 g threshold.
The sorter allows one heavy parcel, so **Watch** shows `HeavyCount = 2` and `DivertBatch = TRUE`.

Write `-100` to `ExtraGrams`. The last parcel now weighs exactly 800 g, so `HeavyCount` falls to 1
and `DivertBatch` turns off. Write `-99` to cross the threshold again. The two results are read-only.
The function reads the array's actual lower and upper indices, including index -1.

## Use one function with several types

Open [generic-functions.st](generic-functions.st) in the PLC panel and press **Play**. `InBand`
checks a `UINT` parcel count and an `LREAL` conveyor speed with the same `ANY_NUM` declaration.
In **Watch**, `countOK` is true and `speedOK` is false. Change `count` to 21 and `speed` to 1
to reverse the results. The [generic function rules](../../docs/st-conformance.md#generic-functions)
explain how the compiler chooses a type. Exporting this example produces `InBand_UINT` and `InBand_LREAL`.

## Generate a standalone function library

[InBand](in-band.st) checks whether a reading falls between two inclusive limits.
Run `npm run --silent specialize-st -- examples/plc/in-band.st --types INT,ANY_REAL` from the repository root.
Paste the output into the PLC panel, then add these lines and press **Play**.

```iecst
VAR valid, near : BOOL; END_VAR
valid := InBand_INT(25, 20, 30);
near := InBand_REAL(1.25, 1.3, 1.5);
```

Watch shows `valid = TRUE` and `near = FALSE`.

## Run a diagram on a machine

Use **Import Project** to open [Gantry-SFC.oip](Gantry-SFC.oip). Press **Play** to follow the active
step through pickup, lift, travel and release in [gantry.sfc](gantry.sfc).
**Run Project Tests** checks that the box returns to A and the axes stay within their travel limits.

To try a parallel chart in an empty project, import [parallel.sfc](parallel.sfc) from the PLC
panel. Press **Play**. Feeding a carton takes two seconds and printing its label takes three.
Both steps are initial. The join waits for both stations. In **Watch**, compare `Cartons`,
`Labels` and `Packed`. Change `FeedDelay` or `PrintDelay` to adjust the next cycle.

Import [feedback.xml](feedback.xml) from the PLC panel to review a loop whose file omits the
execution order. The proposed order runs `NOT` first and feeds the result of `MOVE` back to it
on the next scan. Accept the order, then step through the program to see `Level` alternate.

Open [Jam-FBD.oip](Jam-FBD.oip) and press **Play**. In **Watch**, write `TRUE` to `Start`, then
`FALSE`. The belt stays on. Return to **PLC** to see the timer input and alarm latch in [jam.fbd](jam.fbd).
The editor lists four unconnected tags because `Start`, `Stop`, `Reset` and `JamAlarm` are for Watch
and the project tests. Run the two tests to see ordinary traffic and a box stuck at the sensor.

Run `node examples/plc/build.mjs` from the repository root to rebuild both archives. It uses the
[gantry](../projects/gantry-motion) and [jam detection](../projects/jam-detect) scenes, replaces
their Structured Text programs in memory and runs the saved tests before writing each archive.

The [native runner](../../docs/native-world.md) can run the saved tests directly
from each archive, with the graphical program and the project's own OIP Script parts.

```sh
apps/native/target/release/oip-headless.exe --test-project examples/plc/Gantry-SFC.oip
apps/native/target/release/oip-headless.exe --test-project examples/plc/Jam-FBD.oip
```

See [editing diagrams and scan order](../../docs/plc-diagrams.md).
