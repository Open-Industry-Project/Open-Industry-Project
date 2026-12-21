# Carton transfer

The feeder and receiver each run a Structured Text program on their own virtual PLC.
They exchange four Boolean signals. No supervisory program is needed.

## Inspect the PLCs

Import [CartonTransfer.oip](CartonTransfer.oip) and open the **PLC** panel. Select **Feeder** and then
**Receiver** beside **Organizer**. Each PLC has its own **MainTask** and **Main** instance. The feeder
runs `StageCarton`, the receiver runs `ReceiveCarton`, and both start at 10 ms. Double-click **MainTask**
on one PLC to retime just that machine. Choose **•••** to inspect its signal links and assignments.
The optional **Project PLC** has no line code in this example. **Watch** shows just the feeder and receiver.

## Configure the feeder

With the simulation stopped, select **Feeder** in the scene tree. In **Inspector → Machine settings**,
set **Belt length** to 5 m and **Belt speed** to 1.2 m/s, then choose **Apply**. The staging sensor
moves 2 m along the belt and the connected receiver follows the outfeed. Select **Receiver** to see
its own speed, still 0.8 m/s.

Clear **Automatic feed** on the feeder and choose **Apply**. Press **Play** and the supply waits.
The setting drives the feeder PLC's `AutoFeed` input. Stop and enable the setting again to run the line.
To restore the layout and timings used by the saved tests, choose **Reset to defaults** and **Apply**.
Open **Edit parameters** to inspect or change how each field is connected.

## Run the line

1. Choose **Import Project** and open [CartonTransfer.oip](CartonTransfer.oip).
2. Expand **Receiver** in the scene tree and select its orange **Hold discharge** button.
   Start **Play**.
3. As the first carton crosses the joint (about 4 seconds), press **C** to operate the button.
   The carton stops at the receiver's exit sensor. The next carton waits on the feeder.
4. Press **C** again. The exit clears, the discharge count increases and the feeder releases
   the waiting carton. Open **Machine PLC** on either machine to watch its live signals.

**Run Project Tests** includes this sequence. The 18-second test presses the
button at 4 and 10 seconds, checks that one carton waits on each belt during the hold,
then checks that at least two cartons cross the joint and leave the receiver.

## Take one PLC offline

1. Start a fresh run. Open **Watch**, choose **Receiver** and press **Stop PLC** before the first carton
   reaches the feeder's sensor. Its scan count stops. The feeder keeps scanning and holds the carton.
2. Choose **Disconnect network**, then **Start PLC**. The receiver's scan count advances again. Its
   `Receiver.ReadyToReceive` becomes true, but `Feeder.ReadyToReceive` remains false.
3. Press **Reconnect network**. The feeder gets permission and releases its carton.
4. Press **Restart PLC** to reset the receiver's own program memory. The feeder's scan count continues.

The second saved test, **Stop and restart the receiver PLC**, stops it at 0.5 seconds, checks the feeder's
waiting state, cold starts the receiver at 5 seconds and checks that two cartons leave the line.

## Assemble it yourself

1. In an empty project, use **Import Machine** for [Feeder.oipmachine](Feeder.oipmachine)
   and again for [Receiver.oipmachine](Receiver.oipmachine).
2. Select **Feeder**, open **Machine PLC** and choose **Connect ports**. Pair **Outfeed**
   with **Receiver** → **Infeed**.
3. Leave **Align equipment** and **Wire PLC signals** checked. Review the belt alignment
   and the four proposed connections, then choose **Connect**. Press **Play**.

[StageCarton.st](StageCarton.st) detects a carton with the staging sensor. It reports
`ProductAvailable`, requests transfer when `ReadyToReceive` is true and waits for
`TransferAccepted` before running the belt. A standalone feeder waits at this sensor.

[ReceiveCarton.st](ReceiveCarton.st) reserves the lane when it accepts a request.
It waits for the discharge counter to confirm removal before offering another transfer.
A standalone receiver advertises readiness until its hold button or exit sensor is active.

## Rebuild and verify

Run these commands from the repository root. The generator uses the editor's machine and
project APIs and runs both project tests before writing the three archives.

```sh
node examples/machines/build.mjs
npm test -- src/editor/program/machineTransfer.test.ts
```

The [native runner](../../docs/native-world.md) opens the project and the individual
machines directly. From the repository root, run both saved tests or step a single machine.

```sh
apps/native/target/release/oip-headless.exe --test-project examples/machines/CartonTransfer.oip
apps/native/target/release/oip-headless.exe --project examples/machines/Feeder.oipmachine --steps 120
```

With Node, extract `CartonTransfer.oip` as a ZIP archive and run
`npm run test-project -- <folder>` on the folder containing `project.json`.
