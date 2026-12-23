# Cargo bodies

Cargo packages describe a product's shape and how equipment can handle it.
The [container test fixtures](../src/sim/fixtures/containers/) include a drum that rolls,
an IBC tote with fork pockets and a stackable tote that nests. The
[nesting bin fixture](../src/sim/fixtures/nesting-bin/) shows how to
implement nesting with a custom rig.

## Loading passive products

A project archive carries its own manifest, rig and OIP Script for each product.
The [Rust scene compiler](../engine/world/src/contact_scene/stock/products.rs)
resolves a passive product's parameters, mass, attributes and collision pieces at
placement. Two drums can use the same script and have different diameters and masses.
Both the native and Wasm project readers build the contact shape from the resolved
rig pose. Beams use the same pieces. The renderer groups equal shapes by their local
geometry, independently of the placement and mass.

Run `node scripts/native-catalog.mjs --containers` after building the native
headless engine to compare archived projects on both hosts with the script
worker. It checks default and edited versions of all three containers.

## Soft parcels

Place a Box from the current catalog, select **Body type** and choose
**Soft parcel (experimental)**. Run the scene to see the surface deform.
The default is **Rigid box**. Saved projects keep their own Box definition,
so an older copy can lack this field. In the current Spawner, select **Box**
under **Product** and choose the body type in its settings. The Spawner's
size, mass and colour controls still apply. A box placed in the scene and
one released by a spawner both use the [Rust contact solver](physics-migration.md#deformable-parcels).
Each release keeps its own dimensions when random sizing is on.

The preset models a pressurized shell with flexible edges. Its size and mass
come from the box. Try a 0.6 × 0.3 × 0.4 m parcel weighing 2 kg under a rigid
plate. The [parcel tests](../src/sim/parcelBodies.test.ts)
checks the floor and plate boundaries and the recovery height at 60 and 120 Hz. The preset is illustrative
and has no calibration for a specific packaging material.

- A free shell collides with rigid bodies and other free shells. The
  [parcel tests](../src/sim/parcelBodies.test.ts) check that two
  parcels stay stacked and both report the contact.
- A gripper, pin, drag or joined load uses the nominal rigid box. Release
  restores the original shape with the same cargo ID and velocities.
  A crease does not persist across a hold.
- The editor and recordings show the moving surface. Photo-eyes test that
  surface. Placement, wrapping and other size-based operations still use
  the nominal dimensions.
- The [contact solver](../engine/contact/src/parcel/contact.rs) applies
  conveyor motion and friction at each point touching a driven face. On
  curved conveyors the surface speed depends on the contact position.

### Collision steps

A free shell takes six collision steps per tick at 60 Hz and three at
120 Hz. With only fixed obstacles nearby the [particle solver](../engine/contact/src/parcel.rs)
takes the shorter steps and the rigid world advances once. Before each tick, a moving-layer
query checks the shell's bounds along its expected path. The bounds include a
centimetre for deformation and one tick of approach at 10 m/s. An unusually
fast object can travel farther than that allowance.

When a dynamic rigid body or moving kinematic link is nearby, the entire
world takes the shorter steps together. This costs more on a large line,
but a box resting on the shell can exchange forces with it throughout each
tick. The [stack test](../src/sim/parcelBodies.test.ts) drops a 750 g box
on a 2 kg parcel and checks that it stays on top at both rates. Removing
the load restores independent stepping as soon as the area clears. A
rigid-only world skips the query and advances once per tick.

## Cargo geometry

Choose a shape based on the contact surfaces the product needs.

- **Standard shapes.** Use `geometry.kind: 'cargo'` with `cargoKind` set to
  `'box'`, `'pallet'` or `'tote'`. Any package can use these shapes.
  [`cargoView`](../src/core/frame.ts) resolves the kind, half extents, colour,
  mass and attributes. The [cargo registry](../src/sim/cargoRegistry.ts) and
  [renderer](../src/render/scene/cargo.ts) use these dimensions to build
  colliders and batch meshes. [Beams](../src/core/beamCast.ts) can pass
  between the blocks of a pallet through its fork channels.
- **Custom bodies.** Use a `rig` with a [`cargo` declaration](../src/core/parts/partPackage.ts)
  for shapes such as a drum. Set `friction`, `massParam` and `colorParam` as
  needed. The product has kind `CARGO_KIND_PART`.

## Custom bodies

- **Validation.** A cargo rig must have no joints. Named parameters must
  have the declared types. At the default settings it needs at least one
  colliding link, and the combined collision bounds must be centred on the
  origin. Placement, sensing and wrapping use half extents about that point.
- **Collision.** [`cargoPieces`](../src/core/cargoBody.ts) collects the
  [colliding links](../src/core/rig/rigLinkBody.ts) in their rest poses.
  Box and cylinder links retain their shapes. The [body factory](../src/sim/bodyFactory.ts)
  builds a compound collider for each shape key. The registry caches it
  for reuse, including when products join or leave a unit load.
- **Frames.** `BoxFrame.shapes` holds a key for each body. `shapeRefs`
  maps keys to products and parameters. The [frame protocol](../src/sim/frameWire.ts)
  sends the shape list when it changes and each reference once per run.
  `buildAuthoredCargoFrame` provides the same information before Play.
- **Rendering** ([product.ts](../src/render/scene/product.ts) and [cargo.ts](../src/render/scene/cargo.ts)).
  The editor and simulation share a product template. The compiler resolves the rig's rest pose and combines
  rigid copies by surface, so nine jars in a pack move as one glass group and one lid group. A surface with
  grain in object coordinates keeps its local transform. The decoder expands integer vertex attributes before
  the transform. The colour parameter identifies the paint that takes each body's tint. A fixed label can share
  its initial colour and still keep its own finish. A late model attaches at the current pose and tint if its
  owner still exists. Edits to the product definition rebuild its instances even when the collider key stays the same.
- **See-through pieces** use the transparent pass in both wgpu backends. Opaque machinery and products
  write depth first. Glass and stretch film blend with them without writing depth. The film sleeve follows
  its anchor. The web runs from the machine to the load in world coordinates until the arm parks.
  Gated by `e2e/verify-stretch-wrap.mjs`.
- **Sensing.** [Beam tests](../src/core/beamCast.ts) check the oriented bounds
  before testing individual pieces. A beam that misses the curved side of a
  drum or passes through a gap between pieces stays clear. Zones use the
  centre of the body.

[Cargo tests](../src/sim/cargoBodies.test.ts) check rolling, stability,
collider reuse and validation. [Mesh tests](../src/render/parts/partCargoMesh.test.ts)
cover quantized, interleaved and multi-material models. The
[browser check](../e2e/verify-cargo-bodies.mjs) covers spawning, draw counts
and changes to existing instances.

## Handling capabilities

Define these fields under `cargo`. [`cargoCapsOf`](../src/core/frame.ts) resolves
the flags for each product. A package with none of these fields inherits the
defaults for its shape. Declaring any one field replaces that set of defaults.
For example, a custom pallet with `heavy: true` also needs `forkPockets: true`
if a fork must check its fit.

| Field | Meaning | Example |
|---|---|---|
| `forkPockets` | Check that fork spread fits the approach face. | Pallet |
| `heavy` | Exclude the body from dropped and tipped product counts in flow facts. | Pallet |
| `loadBase` | Anchor a unit load and start stretch film at the base's mid-height. | Pallet |
| `separateContacts` | Mark a compound shape for separate contacts between pieces. | Tote |
| `nestDepth` | Lower matching cargo by this distance in metres when stacking. | Tote foot |

The four flags travel in `LiveBox.caps` and `BoxFrame.caps`. Frames without
flags use the kind defaults. [`cargoSeatOn`](../src/core/frame.ts) uses
`nestDepth` during placement. The [part corpus](../src/sim/partCorpus.test.ts)
checks the kind and rest pose of stored versions.

## Product identity

A spawner retains the product and parameters it used. Selecting that body
[creates a run-owned placement](../src/editor/controller/liveCargo.ts) with
the same product, parameters and live colour. A body without a product
stays transient. Selection alone leaves the saved project unchanged.
`test-project --cargo` and the agent's `get_cargo` report the product.

Older scripts can call `ctx.spawn({ kind })` without a product ID.
[`kindSpawnRef`](../src/core/frame.ts) matches a pallet footprint or tote
size to a standard within 6 mm per dimension. An unmatched size becomes
a box with the supplied dimensions.

## Assemblies

Add an [`assembly` declaration](../src/core/parts/partPackage.ts) to the
base cargo part's manifest. Each slot names a component, its position in
metres relative to the base and any slots that must be filled first.
For example, this base accepts a bottom housing, circuit board and cover
in that order.

```json
"assembly": {
  "slots": [
    { "name": "bottom", "part": "phone.bottom", "at": [0, 0.007, 0] },
    { "name": "pcb", "part": "phone.pcb", "at": [0.0007, 0.0119, 0], "after": ["bottom"] },
    { "name": "top", "part": "phone.top", "at": [0, 0.0151, 0], "after": ["pcb"], "maxTurn": 20 }
  ]
}
```

### Seating a component

After the grippers update, the [station planner](../engine/cargo-geometry/src/station.rs)
checks for a free piece of the requested type. A gripper must release the
piece before it can snap into place. A clamped base can still accept a piece.

The piece's world-aligned bounding box must overlap the box it would occupy
in the slot, expanded on each side by `tolerance` (default 0.003 m).
A long piece can overlap even when its centre is far from the slot.
Use these optional fields to refine the [fit check](../engine/cargo-geometry/src/assembly.rs).

| Field | Effect |
|---|---|
| `quat` | Set the orientation relative to the base as `[x, y, z, w]`. The default matches the base. |
| `reach` | Limit the distance in metres between the piece's centre and the target. |
| `maxTurn` | Limit the angular error in degrees about any axis. |
| `symmetry` | Allow equivalent turns about the slot's up axis, such as 90° for a square pack. The angle must divide 360°. The nearest allowed turn determines both the error and the final pose. |

The [station](../src/sim/assemblyStation.ts) seats the first eligible piece
in the slot. The assembly's `mode` determines what happens next.

- **`fixed`** (default) joins the piece to the base in one rigid unit load.
- **`loose`** positions the piece once. Gravity and friction keep it in
  place. The slot reopens if the piece moves out. Nested pieces with overlapping
  box colliders can push each other a few millimetres apart.

### Fixtures

Set `hold: true` on a slot to hold a product rigidly while it is assembled.
The product retains its own base. For example, the following fixture holds
a lower housing. The housing's own slots accept the other components.

```json
"assembly": { "slots": [{ "name": "nest", "part": "phone.bottom", "at": [0, 0.007, 0], "hold": true }] }
```

A gripper that closes on the product lifts the whole product out of the
fixture. A gripper that also catches the fixture lifts both. A product can
move to another fixture with a compatible slot. See the
[fixture tests](../src/sim/assemblyFixture.test.ts).

A drag, pin or pilot action on a base moves the fixed product as a unit.
Selecting a component removes it together with anything assembled on it.
See [`takeOut`](../src/sim/cargoFlow.ts).

### Collision and handling limits

- The [collision planner](../engine/cargo-geometry/src/station.rs) uses the
  anchor's collider for an incomplete fixed assembly. Protruding components
  can pass through guards or stops. Their colliders become active when the
  last piece is in place and inactive again if a piece is removed.
- A held assembly piece uses `LAYER_HELD_PIECE`. It can pass through other
  held pieces and any load on `LAYER_ASSEMBLY`, including unrelated loads.
  After release, it either snaps into a slot or resumes ordinary collision.
  Loose components keep their individual colliders.
- A gripper cannot extract a product while its fixture is pinned or held by
  another gripper. Manual removal still works.

### Marks and finished products

A filled slot sets a mark with the slot's name. Filling every component slot
sets `assembled` and, if specified, the mark named by `product`. A fixture
sets `occupied` when any hold slot is filled. Read marks through `ctx.marked`
or a beam hit's `marks`. A photoeye with **Only marked targets** set to a
mark name can report it as a PLC `BOOL`.

A load shares one set of marks. A fixture with several products reports their
combined marks. Lifting a product transfers its assembly marks to it. Marks
outside the assembly declarations go with the first product lifted out.

For a fixed assembly, set `"becomes": { "part": "phone.finished", "at": [0, 0.003, 0] }`
to replace the completed product with one model. [`finishProduct`](../src/sim/cargoFlow.ts)
positions the new body in the base's frame and preserves the marks, age and fixture
slot. A hold slot that accepts the original base also accepts its finished product.
A simpler model can reduce rendering work. The fixed assembly already moves as
one physics body. The replacement lasts for the rest of the run. Restarting
restores the authored pieces.

### Importing an assembly

Choose **Import part > A product assembly…** and select a `.glb`. The
[importer](../src/core/parts/productImport.ts) creates a cargo part for each
named object with a hidden box collider centred on the object's bounds.
It derives slot positions from the model. Renaming a piece also changes its
slot ID and mark.

- **The first piece is a fixture that holds the product** assigns the first
  piece a hold slot and uses the second piece as the product base.
- **Finished product** accepts a simpler model for `becomes`. Export it in the
  same coordinate frame as the original so the two align.

Importing under the same name replaces definitions with matching IDs and
skips pieces already placed. Edit slots in the Part Editor's **Assembly** section.

## Limits

- **Rollers.** The physics deck uses a continuous surface. A drum cannot
  wedge between individual rollers.
- **Deformation.** Custom cargo rigs stay rigid. Use the experimental
  [soft parcel](#soft-parcels) setting on a Box to model a flexible shell.
- **Draw cost.** Distinct product shapes can require separate batches.
  Repeated products with identical geometry can share meshes.
