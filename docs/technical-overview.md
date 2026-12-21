# Technical overview

OIP stores a production line as a scene of placed parts. The [simulation engine](unified-engine.md)
moves products and runs the controllers. The [viewport](renderer-parity.md) draws the resulting poses.
See [architecture](architecture.md) for the layers shared by the browser and desktop app.

## Scene format

The scene records each part's package, position, orientation and parameters. Product transfers
depend on the positions and shapes of adjacent parts. [Machine port connections](scene-composition.md#machine-ports)
also record intended alignments so the editor can flag a displaced machine.

This excerpt shows a roller conveyor and a box spawner. Use the editor or the
[project commands](cli.md) to change a project's `scene.json`.

```json
{
  "version": 4,
  "parts": [
    { "id": "pt_1", "type": "part", "packageId": "oip.roller-conveyor",
      "position": [0, 0.75, 0], "rotationY": 0,
      "params": { "length": 3, "width": 0.6, "speed": 0.5 } },
    { "id": "pt_2", "type": "part", "packageId": "oip.box-spawner",
      "position": [-1, 2.2, 0], "rotationY": 0,
      "params": { "boxesPerMinute": 8 } }
  ]
}
```

A standalone scene embeds the referenced packages in `packages`, omitted above.
A [project](projects.md) keeps them in its own library, including copies of built-in parts.
The [scene validator](../src/core/scene/scene.ts) requires scene version 4.
Project files have their own [version and upgrade rules](../src/core/project/project.ts).

### Scene conventions

- **Axes and units.** The coordinate system is right-handed, with +Y up and the floor at y = 0.
  Positions use metres and rotations use radians. The **Length** preference affects display only.
  Changing [scene **Units**](../src/core/scene/sceneUnits.ts) also changes how compatible conveyors
  interpret PLC speed commands. The tag stays `REAL`, but imperial scenes use feet per minute
  and metric scenes use metres per second. Check the program's setpoints when switching units.
- **`position`** locates the [part origin](../src/core/types/base.ts) in world space. A roller
  conveyor's origin is at the centre of the bed surface. A belt's origin is at its tail.
  Run `npm run catalog -- <partId>` to inspect the local footprint, conveyor ends and zone
  bounds. Add `--params length=4` to inspect a conveyor resized to 4 m.
- **Zones.** The despawner tests the centre of a product. Its default zone extends 1 m above its
  origin. If a box disappears before it leaves the conveyor, compare the zone bounds with
  the conveyor's `front` end.
- **`rotationY`** is the angle about world +Y. Positive rotation is counterclockwise
  viewed from above. Local +X points toward world +X at 0, −Z at π/2, +Z at −π/2 and
  −X at π. [Root poses](../src/core/rig/partRoot.ts) can also include pitch and roll.
  [Planar transforms](../src/core/transforms.ts) use yaw alone.
- **Travel direction.** A straight conveyor with positive speed moves product along
  local +X from `back` to `front`. Looking in that direction, the left guard is on
  the −Z side and the right guard on +Z. Negative speed reverses travel.

A project holds one scene, its part library, controller programs and optional
[tests](project-tests.md) and [tutorials](project-tutorials.md). It can also run an
[external controller module](../src/core/project/projectModule.ts). Save a project as a single file or
link it to a folder. See [projects](projects.md) and [scene composition](scene-composition.md).

## Physics

The engine selects [guided motion](guided-physics.md) for compatible conveyor layouts
and [general contacts](physics-migration.md) for scenes that need them. In the contact
solver a moving surface accelerates cargo through friction. Boxes can transfer between
beds or tumble over an open end. [Headless tests](../src/sim/world.test.ts) check
acceleration, seam crossings, falls and reverse travel.

The default physics rate is 60 Hz. With nothing selected, set **Physics rate** in the
Inspector to a whole number from 60 to 1000 Hz. The [simulation clock](sim-clock.md)
schedules [PLC scans](plc-typed-storage.md) alongside physics. In the script worker, a
single default controller can scan on a [dedicated thread](../src/sim/plcThread.ts)
when the page is cross-origin isolated. Named or multiple controllers scan inline.
Both use the same [I/O rules](../src/plc/DEVICE-IO.md). Stop clears the run's spawned cargo.

The [roller pitch grid](../src/core/conveyor/rollerGrid.ts) uses world coordinates
so snapped neighbours form one continuous bed. The pitch comes from the bed's
`distribute.maxSpacing` with world phasing, or defaults to 75 mm.

## Parts

A part package describes its geometry or rig and defines its behaviour in OIP Script
or JavaScript. The [bundled catalog](../examples/parts/) uses OIP Script.
Run `npm run catalog` to list the available parts. For custom parts, see the
[authoring guide](part-authoring-guide.md) and [JavaScript SDK](../packages/part-sdk/).

The scene also supports groups, [annotations](annotations.md) and buildings assembled
from wall, roof and floor modules. The [scene compiler](../src/render/scene/templates.ts)
builds geometry templates. [Machine instances](../src/render/scene/machine.ts) apply
each placement's poses and display values. [`pinShippedAsset`](../src/core/shippedAssets.ts)
resolves each built-in model URL to a versioned copy under `/part-assets/<sha256>.<ext>`.

## Headless tools

The [command-line tools](cli.md) run without a browser and report failures through exit codes.

Use the Jam Detection example to check a project without modifying it.

```sh
npm run catalog -- roller-conveyor --params length=4
npm run validate-project -- examples/projects/jam-detect
npm run check-st -- examples/projects/jam-detect
npm run check-wiring -- examples/projects/jam-detect
npm run check-layout -- examples/projects/jam-detect
npm run test-project -- examples/projects/jam-detect
```

The first command shows the dimensions of a 4 m roller conveyor. The
remaining commands validate the example project, compile its program,
check its wiring and placement, then run its saved tests. Use `npm run capabilities`
to inspect supported language features. To edit a project folder, use
`edit-part` to change a placement or `duplicate-parts` to copy a station.

A saved project folder includes a generated `AGENTS.md` listing the scene's tags,
part IDs and test format.

## Tests

`npm test` runs Vitest, including the headless physics checks. Run an individual
Playwright script with Node, for example `node e2e/verify-first-load.mjs`. Run
`npm run build && npm run gates` for the required end-to-end checks.
See [the test harness guide](e2e-and-budgets.md).
