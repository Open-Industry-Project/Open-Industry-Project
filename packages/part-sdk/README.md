# @oip/part-sdk

TypeScript definitions and JSON Schema for **Open Industry Project** custom parts.

The JavaScript behavior API (`definePart`, `PartContext`, `GeometryBuilder` and `part.js`) is **frozen** at Part SDK
level 63. No new JavaScript callbacks or options will be added, and Community library submissions require OIP Script.
Use OIP Script (`behavior.oips`) for new parts. Existing JavaScript parts still run in compatibility mode. The manifest
definitions (`manifest.d.ts` and `manifest.schema.json`) remain active for OIP Script parts. See the
[migration guide](../../docs/javascript-migration.md) to convert an existing JavaScript part and verify its PLC
connections.

## Choosing a behavior

Start with [OIP Script](../../docs/part-authoring-guide.md#oip-script) for PLC tag logic,
edges, timers, counters and state machines. Put joints and hand-authored links in `manifest.json`
and the script in `behavior.oips`. The [cycle counter](../../examples/oip-script/cycle-counter)
includes a test sequence. The [alarm memory](../../examples/oip-script/array-io)
uses array I/O and a loop to retain 10,000 independent signals.
OIP Script needs no SDK installation.

OIP Script supports [multiple components](../../docs/part-authoring-guide.md#combining-devices-and-logic)
and local feedback. See the [accumulation conveyor](../../examples/oip-script/accumulation-conveyor)
for a drive, encoder, photoeye and stopping rule. The [shelf rack](../../examples/oip-script/shelf-rack)
shows parametric solids and the [profile rail](../../examples/oip-script/profile-rail) shows
swept and extruded shapes and an indexed mesh. The [belt transfer](../../examples/oip-script/belt-transfer)
uses a `draw` block to round rail corners, loft tapered covers and repeat slotted plates.

The [tracked roller conveyor](../../examples/oip-script/roller-conveyor) uses
[typed functions](../../docs/part-authoring-guide.md#functions-and-fixed-size-values),
fixed-size records and arrays, and 3D rotations to stop a case at its leading corner.
Its [draw block](../../docs/part-authoring-guide.md#procedural-meshes) builds the tubes,
axle stubs and drive bands on the resolved grid. The rig supplies the physical deck.

All [catalog parts](../../examples/parts/) use OIP Script. To reuse a
[controller or drawing](../../docs/part-authoring-guide.md#reusing-a-catalog-controller-or-drawing),
start with its rig. Run `npm run check-part -- --capabilities` in a checkout to list the
parameters and ports it needs.

In `behavior.js`, [logic components](../../docs/part-authoring-guide.md#arrays-in-logic-components)
can update arrays of tags and persistent state. Use `each` for a rule that applies
to every element or `setAt` to write one selected element.

Existing `behavior.js` parts continue to run through `step(ctx)` or `react(ctx)` with `PartContext` in the browser and
desktop app. This package supplies autocomplete and type checking for maintaining those parts and for `manifest.json`.
The simulator provides `definePart` at runtime.

Keep one behavior file per project part. Saving just that file in a linked project hot reloads
compatible changes. OIP Script retains state fields with the same name and type when the
component name stays the same. An invalid save leaves the last working behavior running.

## Stability

The JavaScript callback API is frozen at Part SDK level 63 (`JS_SDK_FROZEN_LEVEL` in `src/core/parts/partSdk.ts`), and
`npm run build-part-sdk -- --check` enforces that its declarations do not change. Manifest types and OIP Script
capabilities can still advance `PART_SDK_LEVEL` (`0.<level>.0`). The [SDK level](../../docs/part-sources.md#the-part-sdk-level)
records which capabilities were available when a part was built, and an older app warns when it encounters a part from a
newer level.

The loader migrates supported older manifests and leaves the script source unchanged. Keep the source under version
control and rerun your part tests when upgrading.

## Setup

The SDK is not on the npm registry. Install it from a checkout of the repository:

```sh
npm install -D path/to/Open-Industry-Project/packages/part-sdk
```

Add a `jsconfig.json` next to your parts so VS Code checks them against the SDK:

```json
{
  "compilerOptions": {
    "checkJs": true,
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "strict": true,
    "types": ["@oip/part-sdk"]
  },
  "include": ["**/*.js"]
}
```

Listing the SDK in `types` makes the `definePart` global available, so your script doesn't
need any imports.

## Writing a JavaScript part

```js
definePart({
  // Params that show up in the inspector.
  params: {
    speed: { type: 'number', default: 0.6, min: 0, max: 4, step: 0.1, label: 'Belt speed (m/s)' },
    reverse: { type: 'boolean', default: false, label: 'Reverse direction' },
  },

  // Runs every sim tick. Must be deterministic, so don't use Date or Math.random.
  step(ctx) {
    // ctx.params.speed is typed `number` and ctx.params.reverse is typed `boolean`,
    // based on the params above, so no casts are needed.
    const dir = ctx.params.reverse ? -1 : 1
    const s = ctx.params.speed * dir
    ctx.setSurfaceVelocity({ x: ctx.forward.x * s, y: 0, z: ctx.forward.z * s })
  },
})
```

`ctx` autocompletes without any import or `@typedef`, for example `dt`, `simTime`, `params`,
`position`, `forward`, `rng()`, `setSurfaceVelocity()`, `readTag()`, `writeTag()`. The full
surface is `PartContext` in `index.d.ts`.

With `strict` on, state declared at the top of the script (`let raised = null`) is an
implicit `any` to the type checker (TS7034). Give it a type, for example
`/** @type {number | null} */ let raised = null`. Top-level state belongs to each placed part
separately, since every placed part runs its own copy of the script.

## The Manifest

The manifest describes geometry, rig links and joints, assets and materials. It also records
the conveyor kind (`conveyor`), an optional boolean that switches the PLC link (`commsParam`),
how the part connects to other parts (`snap`), the cargo it stores (`holds`), and, for a project's
copy of a part from elsewhere, where it came from (`origin`). It's typed as `PackageManifest` in
`manifest.d.ts` (also exported from the package root), and each shape kind has its own
documented interface (`RigMeshShape`, `RigBoxShape`, and so on). Without `commsParam`, each tag field
that names a tag is connected. There's also a JSON Schema,
so your editor can complete and check the JSON directly:

```json
{
  "$schema": "./node_modules/@oip/part-sdk/manifest.schema.json",
  "id": "acme.pop-up-stop",
  "name": "Pop-up Stop",
  "geometry": { "kind": "rig", "links": [], "joints": [] }
}
```

From a checkout of this repository, `npm run check-part -- <folder>` checks the manifest against the
schema, builds the behavior the same way the app does, and reports the part's footprint,
signals, joints and colliders. The authoring guide (`docs/part-authoring-guide.md`) covers
the rest, including importing a GLB and testing a part without a browser.

A part can also be written as one `part.js`: a `definePart` that holds the manifest too, in `manifest`
(`PartSourceManifest`), and can compute its rig from its params in `rig(params)` (`PartRigSource`). From a
checkout of this repository, `npm run build-parts -- <folder>` writes the folder's `manifest.json` and `behavior.js` from it.
The app reads only those two files and ignores `manifest` and `rig`.

## Determinism

Use `ctx.simTime` for simulation time and `ctx.rng()` for repeatable random
values. The generator uses the part's resolved parameters as its seed. To give
otherwise identical placements different sequences, declare a numeric `seed`
parameter and set a distinct value on each placement.
