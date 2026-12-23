# Scene composition

A scene stores the layout of a production line. Use groups to move related equipment
together and [machines](#reusable-machines) to reuse equipment with its control logic.

## The data model

- **Scenes.** Each entry in the [part list](../src/core/types/parts.ts) records
  a type, world position, rotation and parameters. Physical transfers depend on
  geometry. A saved port connection also records the intended alignment so the
  editor can flag a displaced machine.
- **Soft parenting.** The optional [`parent` field](../src/core/types/base.ts)
  names the parent by ID. Moving or rotating it updates the world coordinates
  of its descendants. Delete and Duplicate also apply to the whole subtree.
- **Groups.** A group is a parent with no mesh or simulation body.
- **Part packages.** Each placement references its [definition](part-sources.md)
  by ID. Editing the definition updates all placements. Within a rig, [link poses](../src/core/rig/rigPose.ts)
  are relative to their parents.
- **`partRef`** names another part by ID, for example a spawner's interlock.

## What a copy shares

Duplicating a group copies its layout. Moving equipment in one copy leaves the others in place.
They still reference the same part packages. Each machine placement has its own scheduled PLC
instance. Several instances on one PLC can share a program definition. A copy on a new PLC
has its own editable source.

The [Rust scene compiler](../engine/world/src/scene.rs) and [script worker](../src/sim/world.ts)
both use world coordinates when building collision bodies. The [viewport](renderer-parity.md)
derives its own geometry and instances from the same layout.

## Reusable machines

1. Build and wire the equipment. For several parts, select them and choose **Reparent to New Node** to give them
   one parent. A single part can also be the root.
2. Stop the simulation. Right-click the root in the scene tree and choose **Machine PLC…**. Select an existing
   scheduled program or write a new one. The starter uses the equipment's configured tags. Check the I/O mappings
   and press **Attach program**. **Edit program** opens the definition in the PLC panel.
3. Run the machine and test it. With the root selected, choose **Export Machine** in the machine dialog or the
   project menu. Send the resulting `.oipmachine` file.
4. In the destination project choose **Import Machine…**. The new root is selected. Move it into position and use
   **Connect ports** or **Individual PLC connections** to wire it. **Duplicate** places another independent
   copy. Use Export and Import to transfer a machine between projects.

A machine file carries its own copy of each part, and importing it adds those versions to the project even when the
app has a newer one. If the project already uses a different version of one of them, the import is refused.

Each OIP Script array takes one row in **Equipment I/O**. Map the base name to a one-dimensional PLC array
of the right direction and element type. For example, a 10,000-element part output named `Eye` generates
`Eye : ARRAY[0..9999] OF BOOL;` in `VAR_INPUT` for a Boolean signal. An existing array can be longer if it
covers all those indices. With more than 64 signals, filter by tag or page through the list. For large programs,
type the variable name to narrow the suggestions.

For example, a conveyor with a run tag `Motor` and a feedback tag `Moving` can use this program.

```iecst
PROGRAM Transfer
VAR_INPUT Enable, Moving : BOOL; END_VAR
VAR_OUTPUT Motor, Ready : BOOL; END_VAR
Motor := Enable;
Ready := Moving;
END_PROGRAM
```

Name the instance `A` and map the two conveyor fields to `Motor` and `Moving`. The part will show `A.Motor` and
`A.Moving`. A line program can drive `A.Enable` from its own declared output. Connect `A.Ready` to `A_2.Enable`
to start a second copy once the first is moving. The two instances have their own counters, timers and variables.
**Detach** keeps the PLC and its program. Standalone signals use the PLC and local instance names again.
Detaching removes the machine's ports and their project connections. Deleting an attached root removes
its public binding and line connections.

The archive holds the subtree, its part definitions and assets, the attached programs, the definitions they need,
and their schedules. It uses the [project folder format](projects.md) and the same part validation as a project.
Sharing requires a scheduled program on the built-in controller. A dedicated PLC can carry its own globals,
helper programs and internal links. Use named I/O to reach equipment outside the subtree. Machine roots
cannot nest. The importer allocates new part ids and controller names, remaps internal references and
rewrites the actual tag fields for the new instance. A project keeps its own line connections.

When loading [older projects](projects.md), the editor reports any discarded assembly
definitions. Existing placements keep their world coordinates. The editor ignores obsolete
copy metadata (`masterId`, `instanceId`, `masterKey` and `overrides`).

## Machine parameters

The creator chooses which settings a machine exposes. Each placement stores its own values. Changing a
setting leaves the PLC source and other copies' settings alone.

### Expose a setting

1. Stop the simulation, open **Machine PLC** on an attached machine and choose **Add parameter**.
2. Choose a target. The target determines the field type. Equipment properties include numbers, switches,
   text, choices, products and cells of numeric tables. For a product, select the alternatives to include
   in the machine. A PLC target can be an unused scalar input or an element of an input array.
   Select a range such as `Rx[-1..65536]` and enter its index. Inputs already wired to parts, links or
   port signals are reserved. Using `Rx[-1]` for a link leaves `Rx[65536]` available as a setting.
3. Give the field a label and default. For numbers, choose a unit and optional limits. The unit is a
   display label. PLC time values use milliseconds. Choose **Add target** to drive several fields with
   one setting, then **Save parameter**.

A numeric target can receive the setting multiplied by a scale plus an offset. Part positions use the
machine root's axes, even on a turned machine. A port's position uses its physical anchor's axes. Use
**Keep current position** to calculate the offset for a scale. For example, a straight conveyor whose
origin is the infeed can grow by one metre for every metre of length added. A sensor near the outfeed
uses a scale of 1 to keep its distance from the end. Equipment moves only where the author has set up
the corresponding targets.

### Configure a placement

Select the machine root in the scene tree. Change the fields under **Machine settings** in the Inspector
and choose **Apply**. OIP applies the settings, updates the affected equipment and keeps already seated
physical connections aligned. The edited root stays in place. A change that cannot preserve a closed
loop is refused. One **Undo** restores the settings and layout together. **Reset to defaults** stages
the creator's values for the next **Apply**.

A configured PLC input receives the setting at each scan. A parameter is configuration, so stop the
simulation before changing it. Use ordinary controls or signals for values an operator changes during
a run. Removing a parameter leaves equipment at its current values and releases any configured inputs.
Export and Duplicate carry both the current settings and their defaults. See the
[carton transfer example](../examples/machines/README.md) for an adjustable feeder.

## Virtual PLCs

Open the **PLC** panel and choose a controller from the selector beside **Organizer**. **Project PLC** is
the optional supervisor. Each other PLC has its own program files, task schedule, tags, memory and I/O.
Changing the selection switches the code and task tree. Two controllers can each run an instance named
`Main` on `MainTask` and declare different programs with identical names. Double-click a task to edit its
interval and priority. Stop the simulation before editing a device.

When the project program is empty, the machine PLCs exchange signals directly. The **Project PLC**
remains available for editing, but it has no running task or entry in **Watch**. Adding supervisor code
brings it into the next run. All controllers use the same simulation clock, each on its own schedule.

1. Press **＋** in the PLC panel to create a controller, for example `East`. Give it a program and repeat
   for `West`. Both can run without any equipment attached.
2. Use **•••** to see assignments and choose **Signal links**. Connect the declared output
   `East::Main.Running` to the input `West::Main.Enable`. The two variables must have the same type.
   A standalone PLC's global variable uses a name such as `East::Count`.
3. To attach a local program to equipment, select the equipment root and open **Machine PLC**.
   Choose the scheduled instance from the program list, set the machine name and map the part signals.
   A binding called `Infeed` exposes the program's `Running` as `Infeed.Running` to the line.
   Its local declarations keep their original names.

Existing projects keep their controller assignments. For a virtual PLC whose code still lives in the
project source, choose **Separate … into its own PLC document** in the selector. OIP copies its definitions
and schedule. The original library remains available to the line.

With the simulation stopped, open **Machine PLC** and use **Controller**. Choose another machine's PLC to
share its controller, **New virtual PLC…** to run independently, or **Project PLC** to run with the line
program. Programs sharing a PLC have separate variables but stop, restart and fault together. To ship several
PLCs in one machine, attach programs to separate pieces of equipment, place them under an ordinary group and
choose **Export Machine** on that group. Its internal connections travel with it.

During Play, open **Watch** and select a controller, or open its machine's PLC badge. The scan count shows
which controllers are running. The controls operate on the selected PLC and leave simulation time running.

| Control | Effect |
|---|---|
| **Stop PLC** | Suspend scans, retain memory and drive field outputs to zero, false or empty text. Watch still shows the stored variables. |
| **Start PLC** | Resume scanning from the retained state. |
| **Restart PLC** | Reset program memory, timers, counters and scan schedule. Held forces and the network connection state remain. |
| **Disconnect network** | Clear pending messages and peer inputs in both directions. Local equipment and PLC scans continue. |
| **Reconnect network** | Resume exchanging current output values. |

A scan fault stops that PLC and shows the fault in Watch. Restart it after correcting the cause. Compilation
and wiring errors still prevent the line from starting. These controls are operating actions. They do not
change the saved project.

On one PLC, a link reads the previous scan's output. Across virtual PLCs, all receivers sample the preceding
simulation step's outputs before any PLC scans. **Extra network delay** adds 0–60,000 ms each way, rounded up
to a simulation step. A pulse shorter than the sampling interval can be missed. Hold a request until its
peer acknowledges it. If the application must distinguish loss of communication from a valid zero, add a
heartbeat and timeout to its PLC programs. This network simulates signal delivery and outages at step
boundaries. It has no packet traffic or external hardware connection.

## Machine ports

The [carton transfer example](../examples/machines/README.md) includes two machine files, their PLC sources and
a working line. To try it directly, open [CartonTransfer.oip](../examples/machines/CartonTransfer.oip) with
**Import Project**. Its saved test holds one carton at discharge, checks that the next one waits on the feeder,
then releases the first and checks the discharge count.

### Author a port

Open the root's **PLC** badge and choose **Add port**. Give it a name such as `Outfeed`. Select either or both
of the following options. A machine can have several ports, including ones on different pieces of equipment.

- **Physical port**. Choose a reference part under the machine root, or the root itself. **Fit to part** suggests
  a seat using the conveyor end or a declared [SDK port](part-snap-connectors.md#declared-ports). For another
  kind of equipment, set the local frame yourself. The offset uses metres and its Y component sets elevation.
  The editor shows angles in degrees. The file stores X, Y and Z angles in radians, composed in YXZ order like
  a part. Local +X points away from the machine at either end. Local +Y points up. Moving the reference part
  carries the port with it. Fit again after resizing equipment if the transfer face has moved in that frame.
- **PLC interface**. Choose the material transfer preset or a custom interface. Each public signal binds to a
  declared elementary `VAR_INPUT` or `VAR_OUTPUT` of the attached program, including an indexed element.
  The signal can have a different name
  from the variable. Use **Peer signal** when the two ends use different public names. A standalone interface
  such as `LineControl` can expose `Enable`, `Reset`, `Running` and `Faulted` without a physical port.

For a direct PLC link, choose the source output and a destination input of the same type. The editor
shows one choice per array column and an index field for the selected column. For example, a machine
named `West` can send `West.Tx[65536]` to `East.Rx[-1]` without wiring either cell to equipment.
Use the declared spelling and a signed decimal index in the declared range. A field of a record array
can be an endpoint too, such as `East.Cells[-1].Ready`. Only the selected elements travel over the link.
The [machine-ports CLI](cli.md) accepts the same names.

### Align and wire

Select the machine that should stay put. Open **Machine PLC** and choose a port, then **Connect ports**.
Choose the other machine and port. The preview uses the same poses and PLC declarations as the final edit.

- **Align equipment** moves the second machine and its descendants together. The two origins meet, the outward
  axes oppose each other and the top faces agree. Each physical port has room for one peer. Connection types
  must match, directions must allow a transfer and two specified widths must agree within 1 mm. If both ports
  list products, they must share a product identifier. These checks compare the declared interfaces. Check
  actual product clearance and surrounding equipment in the simulation.
- **Wire PLC signals** pairs opposite directions by public name or explicit peer name. The protocol IDs must
  match. A custom mapping can select another compatible output on the opposite port. Every input must have
  one writer and the PLC types must match. A sensor already writing that input prevents a second writer.

Choose either operation or both. **Connect** commits the placements and links in one undo step. **Disconnect**
removes that connection and its links, leaving the machines where they stand. Other individual links survive.
To move a connected line, move the machines together. The editor checks the intended seating within 1 mm and
0.001 radians. Separating them, breaking a signal declaration or losing a link produces a wiring error before
the controller runs. Reconnect the machines or repair the declaration. While running, open the PLC badge to
inspect the live values. For short pulses use a project test, since the watch display samples the program.

### Material transfer

The `material-transfer` interface defines four Boolean signals. Both ends bind the same public names.

| Signal | Outfeed | Infeed |
|---|---|---|
| `ProductAvailable` | Output | Input |
| `TransferRequest` | Output | Input |
| `ReadyToReceive` | Input | Output |
| `TransferAccepted` | Input | Output |

The two programs may communicate directly. A line PLC is optional. The preset only defines the interface.
The [feeder](../examples/machines/StageCarton.st) holds its request until the receiver acknowledges it.
The [receiver](../examples/machines/ReceiveCarton.st) reserves its lane until the discharge counter advances.
Interlocks, timeouts and recovery are decisions in the PLC code. SDK parts still operate the sensors and
conveyors, and the physics simulation moves the product.

See [headless inspection and connection](cli.md) and [agent tools](agent-tools.md) for programmatic access.

## PLC tags

The names in a part's tag parameters are the names the PLC binds. A machine uses explicit `Instance.Variable`
names even on its first placement, so the wiring checker, project tests and Play see the same names. A document
that sets the retired `tagScope` on a group loads with a repair line. There is no implicit group prefix.

The controller's `programs[].machineRoot` identifies the attached part. Its optional `links` list connects
declared outputs to inputs on the default controller. The names must match the declarations exactly, with the
same elementary type and only one writer per input. Before each task scan the link copies the last completed
output into its target input. A force on that input takes precedence. A link is project wiring and does not
travel in a machine file or a standalone PLC program export.
