# Part SDK vocabulary

The [package format](../src/core/parts/partPackage.ts) is 7.
[Stored package upgrades](../src/core/parts/partUpgrade.ts) support formats
4 and later. Format 7 numbers program rows from 1.

## Where to declare each feature

A project part contains `manifest.json` and one behavior file. Catalog
parts use `rig.json` as their manifest. Start with
[OIP Script](part-authoring-guide.md#oip-script) for new parts. See the
[migration guide](javascript-migration.md) for existing JavaScript parts.

| Feature | Declaration |
|---|---|
| Identity | Manifest fields such as `id`, `name` and `category` |
| Inspector settings and PLC signals | OIP Script parameters and ports, or JavaScript `definePart({ params })` |
| Body | Rig links, joints, models and materials in the manifest. OIP Script can add `geometry` links. |
| Visual detail | OIP Script `draw` or a JavaScript `geometry()` callback |
| Connections | `snap` and `ports` in the manifest |
| Behavior | OIP Script logic, components or a controller. JavaScript can use components or callbacks. |

A servo is a joint with a `servo` declaration. JavaScript declarations of
`joints`, `grippers`, `lamps` and `servos` give typed access to those names
on `ctx`.

## Geometry kinds

- **`'rig'`** uses links and joints. The links define the solids. Additional
  meshes drawn by the script are decorative.
- **`'drawn'`** uses procedural meshes. See [`MeshPart`](../src/core/parts/partApi.ts)
  for the fields a JavaScript callback can return.
- **`'cargo'`**: a box, pallet or tote the line carries. A rig with a `cargo` block is cargo too
  ([cargo-bodies.md](cargo-bodies.md)).

A one-box conveyor is a rig with one `conveys` box. There is no separate deck geometry or shape kind.

## Look: `finish`, `material`, `color`

- **`finish`** picks a host material: `'frame'`, `'guard'`, `'leg'`, `'bolt'`, `'gapfill'`, `'roller'`, `'belt'`,
  `'tread'`, `'deck'`, `'mesh'` (`Finish` in partApi). The same value set applies on a link and a submesh.
  On a link, `finishParam` names an enum param whose options are finishes, so the Inspector picks the look.
- **`material`** names a package material. **`color`** is a flat tint.
- Belt scroll and roller spin go with the finish: they are how that material looks when it moves. A drawn submesh
  can also declare `scroll` and `spin` itself (a chain's links, a pulley). A mesh link turns its model's own nodes
  (rollers, drums) with `spinNodes` and slides them (a belt top, a chain) with `slideNodes`.
- **`outline`** is a primitive link's wireframe edge colour. **`opacity`** on a link is idle translucency. On a lamp
  it is the lit lens.

A finish is only a look. What the host does with a piece is declared on its own, below.

## What the host does with a piece

These are separate from `finish`, so a look never switches behaviour on:

| Field | On | Meaning |
|---|---|---|
| `sideGuard: 'left' \| 'right'` | box link, drawn submesh | a conveyor side guard wall: a butting neighbour opens it, a flush merge retracts it, collinear neighbours merge into one wall, and it has no friction |
| `sideRail: 'left' \| 'right'` | box link | a below-deck rail: a flush merge retracts it, a butting neighbour never opens it |
| `bed: true` | link on a conveying rig | the solid belongs to the conveyor bed, so cargo sliding across it does not snag |
| `notchable: true` | box link | the walking deck, which a neighbour's edge mount notches ([part-snap-stairs.md](part-snap-stairs.md)) |
| `conveys: true` | box link | a conveying surface, at the velocity the behavior sets |
| `friction: number` | link | the surface's friction, on the scale of a conveyor's `frictionParam` (0 to 2). Omitted is the host's 0.6. A side guard has none, and a `conveys` deck takes the conveyor's `frictionParam` |

`sideGuard` and the platform's railing cut are different words because the rules differ: a guard also thickens,
merges and has no friction, while a railing does none of that.

## Solidity: `collision`

- On a link, omitted means the shape's default: a `box` or `cylinder` collides as itself, and a `mesh`, `cone`,
  `frame`, `label` or `leg` does not. `collision: 'none'` renders the link with no body. On a `mesh` or `frame` link,
  `collision: { box: [x, y, z] }` collides as a box centred on the link origin. On a `frame` that box draws nothing
  of its own.
- On a drawn submesh, `collision: 'box' | 'hull'` makes it solid. Omitted means decorative.

## Showing and hiding: `showParam`

`showParam` names a boolean param that hides a link, arrayed or not, and it survives the railing cut. Written
`'param=value'`, it names an enum param instead, and the link exists only while that param holds `value`. A sensor
beam's own `showParam` hides only the drawn line. Its `rangeParam` sets the beam's length, for sensing and drawing.

## Lamps

A link or submesh carries `lamps: [{ name, emissive, offColor?, opacity? }]`. `emissive` is the lit colour and
`offColor` the dark one. On a link `name` defaults to the link's name, and a mesh link's lamp also names the
`material` it lights. The behavior switches them through `ctx.lamps` / `ctx.setEmissive`.

## Grippers: `grip`

A link with `grip` is a gripper, and the block sizes what it takes: `zone`, or `radius` (the pickup sphere) with
`radiusParams` to size it from params, and `forks`. `takes` names the one part the gripper is made for: it takes a
single body of that part and holds it at a set place. Any link can still be commanded to grip at the host's 0.2 m default reach. The script's `grippers` list is
only a typing aid, like `joints` and `lamps`.

## Footprint: `bounds`

`bounds: { length, width, top, bottom?, centerX?, centerZ?, params? }`. `length` runs along local X and `width` along
Z. The box is centred on the origin unless `centerX` / `centerZ` move it. `top` and `bottom` are heights in the part's
own frame, so no field means "height from where". `params` ties fields to the part's size params. A cargo box has a
centred `size` instead.

## Joints

A joint's `min` / `max` are its static limits. `minParam` / `maxParam` let an instance's params narrow them, the same
way sizes follow params.

## Declared roles instead of reserved names

The host reads no param by its name. A part declares what it means:

- **`conveyor: { bed?, surface, speedParam?, reverseParam?, frictionParam?, endRollerInset? }`** in the manifest says
  the part is a conveyor to its neighbours: its bed kind (`'straight'`, `'spur'`, `'path'`, `'arc'`, `'sweep'`,
  `'turntable'`), what cargo rides on, and which params are the speed, the flow reversal and the surface's friction
  against a carton. `endRollerInset` sets how far in from each end an `arc` roller bed's first and last axles stand. The viewport's drag handles only decorate it; they do not decide it.
- **`commsParam`** names an optional boolean param that connects the part's tags to the PLC. The wiring check reads
  it. A part without one is connected by each tag field that names a tag; no built-in declares one.

These are on the manifest, not the param spec, because params are baked from behavior code and the manifest is what
a stored part keeps.

## Connectors: `snap`

`snap` lives in the manifest. Its kinds ([part-snap-connectors.md](part-snap-connectors.md)):

- **`flush: true`**: seat against any part's nearest vertical face, at the part's own height.
- **`tile`**: edge-to-edge tiling with its own group, at the target's height ([part-snap-edges.md](part-snap-edges.md)).
  This is a separate word from `flush`, because the two pair with different targets at different heights.
- **`mounts`**, **`surfaces`**, **`track`**: a device seating on a host surface, and the host's half
  ([part-snap-surfaces.md](part-snap-surfaces.md)).
- **`chain`**: end-to-end chaining of a linear part ([part-snap-chain.md](part-snap-chain.md)).
- **`edgeMount`**: seating along a host deck edge ([part-snap-edge-mount.md](part-snap-edge-mount.md)).

## Behavior

See [OIP Script execution](oip-runtime.md) for signal timing and component state.

In JavaScript, `step(ctx)` runs each tick. A reactive callback, `react(ctx)`,
runs on the first tick, on input changes and when a request made with
`ctx.again()` or `ctx.wakeAt()` becomes due. Its commands remain in effect
between calls. Choose one callback.

Use `ctx.joints`, `ctx.grips` and `ctx.lamps` for declared names. For computed
names, use `setJoint`, `setGrip` or `setEmissive`. Conveyor commands include
`setSurfaceVelocity` for a line, `setArcSurfaceVelocity` for a turn,
`setSurfaceSpeed` for hinged sections and `setDeckDrive` for a specific deck.

## How the vocabulary is held

[partCorpus.test.ts](../src/sim/partCorpus.test.ts), [hostFacts.test.ts](../src/editor/hostFacts.test.ts) and
[bundledPackageData.test.ts](../src/editor/parts/bundledPackageData.test.ts) verify every shipped part's declarations
and recorded runtime behaviour.
