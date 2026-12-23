---
name: make-a-part
description: Write, change, migrate and test an Open Industry Project part in OIP Script (or maintain a legacy JavaScript part). Use when a line needs a part the catalog lacks, when asked to model a machine from a spec or a CAD file, when converting a frozen JavaScript part to OIP Script, or to change how a built-in part looks or behaves, through the desktop app's MCP tools (oip) or the repo's part folders and CLIs.
---

# Building and testing a part

Check that the part loads, inspect its position and motion, then test its behavior in a scene.

## Choose the behavior

- Start with **OIP Script** for PLC tag logic, counters, edges, delays and state machines. Put static geometry
  in `manifest.json` and the `oip Name { ... }` source in `behavior.oips`. Declare tag bindings with `input` and
  `output`, settings with `param` and private memory with `state`. Each `write` sees the new state after `next`.
- For a physical presence beam and optional lamp, start with the `diffuse-sensor` OIP Script example.
  For a two-position joint, start with `blade-stop`. See `physical` in the capabilities response for
  position feedback. Match each reference to a manifest or script-defined rig link.
- Combine components and logic in one script. Start with `accumulation-conveyor` for a drive, encoder and
  photoeye. Read `components.kinds` for field names. Local feedback uses the placement's previous outputs.
- Write solids, repeat patterns and visual meshes in a `geometry` block. See `shelf-rack` and `profile-rail`.
- Draw visual meshes that follow the parameters in a `draw` block, as the built-in parts do. See `belt-transfer` and
  `examples/parts/fence`.
- The **JavaScript SDK** (`behavior.js` and `part.js`) is frozen. Write all new parts in OIP Script: the tools
  refuse a new JavaScript part, and `check-part` needs `--existing-js` to check one that already exists. Existing
  JavaScript parts run in compatibility mode until support for them ends on February 1, 2027.
- To convert a JavaScript part to OIP Script, keep its part ID, manifest, parameters and tag names, rewrite its
  logic or drawing using `get_part_sdk({ capabilities: 'oip' })`, check it with `check_part` and prove parity with
  `run_test`.
- Keep the existing source format during routine edits unless migrating. A project part has exactly one behavior file.

## MCP or CLI: the same steps

| Step | MCP (desktop app open) | CLI (repo checkout, part folder) |
|---|---|---|
| Learn OIP Script | `get_part_sdk({ capabilities: 'oip' })` | `npm run check-part -- --capabilities` (JSON) |
| Start with a tested example | `get_part_sdk({ example: 'cycle-counter' })` | `examples/oip-script/cycle-counter/` |
| Look up JavaScript or a rig | `get_part_sdk({ symbol })`, `get_catalog({ id, source: 'outline' })` | `docs/part-authoring-guide.md`, `packages/part-sdk/*.d.ts`, `examples/parts/<name>/` |
| Check a draft | `check_part` (typed diagnostics, keeps nothing) | `npm run check-part -- <folder>`, or `npm run check-part -- <folder> --test <folder>/sequence.json --json` |
| Make or change it | `save_part_definition` (create without `id`, or edit/fork with `id` in one undo step) | write/edit `manifest.json` + `behavior.oips` in `parts/<slug>/` (or `part.js` and rebuild) |
| Adjust a rig without `part.js` | `save_part_definition` (`links` / `joints`) | `npm run edit-rig -- <folder> --links '[...]'` or `--joints`, `--materials`, `--defaults k=v` (JavaScript defaults only) |
| Bring a model or robot | `import_asset` (.glb, .step, .stp, .usd*, .urdf, .xacro) | `npm run import-model`, `npm run import-urdf` (a robot), `npm run inspect-glb` |
| Look at it | `apply_edits` (`op: 'add'`), then `capture_view` | `npm run shot-part -- <folder>` |
| Prove it | `run_test` with a spec on a scene using it | `npm run test-project -- <project>` |
| Tune how it moves cargo | `run_test` with `cargo: [t, ...]`: every body's position, tilt, heading, velocity and what it touches at those sim times, the same each run | `npm run test-project -- <project> --cargo 3,4,5` |

The MCP tools take a manifest object and the source text as `behavior`. Other OIP Script examples include
`sensor-debounce`, `actuator-cycle`, `conveyor-interlock` and `batch-sequence`.

For a live edit, save just the existing behavior file in the linked project. Compatible changes keep the
simulation running. Keep the OIP component name and state field names and types to retain values.
An invalid save leaves the last good behavior running. Call `sync_folder` after file edits and inspect
`folderError` and `conflict` before testing. Changes to public declarations or geometry can stop the run.
If `stoppedRun` is true, call `control_sim({ action: 'run' })` again.

The MCP tools never write a `part.js`. For a JavaScript part built from one, `get_catalog({ id, source: 'outline' })` returns it as
`partJs` with the build command, and `save_part_definition` warns that it changed only the build output.
Build the source in its own folder (`npm run build-parts -- <project>/parts/<slug>`), then call `sync_folder`.

On the CLI side a part can be one `part.js`: a `definePart` holding `manifest`, the params, `rig(p)` computed from
the params, `geometry()` and `step()`, importing shared modules by relative path (a project keeps them in
`parts/_shared/`). `npm run build-parts -- <folder>` writes the folder's `manifest.json` and `behavior.js` from it,
and `npm run check-part -- <folder> --existing-js` checks that build. This is for parts already written that way. The guide's "Writing a part as one `part.js`" has the details.

## 1. Copy before you write

Start from a matching OIP Script example or the closest built-in (`get_catalog`, then `get_catalog({ id, source: 'outline' })`). Keep its
param, snap and conveyor conventions.
A belt's origin is its tail, a roller conveyor's is its centre, and placement and snapping use the footprint.

Decide early where the look comes from. Import a model when the look matters or one exists. Draw in code when the
part is a few plain shapes or its shape changes in a way that stretching, moving and repeating pieces cannot follow.
Both can resize: the guide's "Code or a model? Decide first" has the recipe for model pieces. Either way the part
declares its colliders, decks, bed, ports and joints, driven by the same params as the look, and the script its tags.
A conveyor's two ends come from its bed. A side exit or an odd infeed is a `ports` entry, and a GLB can carry ports,
decks and joints in `extras.oip` (docs/sim-ready-models.md).

A model from CAD is a rig: each moving piece is its own link. A rig and a drawing mix: a rig's moving links can take their look from
`geometry()` (`MeshPart.link`). A row of identical moving solids (a sorter's slats or shoes, pushers, buckets) is
one posable array link, never numbered links: see "Rows of moving carriers" in docs/part-authoring-guide.md.
An arm that picks and places is a robot: declare `robot` and teach it waypoints and jobs as params, never write the
joint motion in the script ("Robots: let the host run the controller").
A machine with carriers publishes which carrier stands at each station as tags, so its program tracks cargo by
carrier number instead of repeating the part's geometry.

## 2. Check, then make

- Run `check_part` on every draft. Fix OIP Script errors by code, line and column. The tool also reports
  misspelt manifest fields, nondeterministic JavaScript (`Math.random`, `Date`, timers), broken rig or snap references, and
  a `ctx.sense` or `ctx.zone` naming a beam or zone the rig lacks (the host would read it as clear or empty).
  A draft that bakes also comes back with `warnings` and `notes`, over MCP and the CLI alike: a model outside its
  bounds, a solid in a conveying lane. Read them and fix each, or know why not.
- Read and change a large part by its pieces. `get_catalog({ id, source: 'outline' })` outlines one (a conveyor's script is 50 to 100
  thousand characters): read the script with `source: 'behavior'` and `lines`, and change it with
  `save_part_definition`'s `behaviorEdits` and `links` / `joints`, not by sending the whole script or rig back.
  `get_part_sdk({ symbol: 'PartContext.sense' })` reads one member of the `ctx` surface.
- Declare JavaScript params in `definePart`, never in the manifest. A tag param needs its direction (`in` = the PLC drives
  the part) and its ST type, or the wiring check cannot help the line that uses it.
- `save_part_definition` refuses a draft with problems and list them, so a part in the project's parts
  always bakes.

## 3. Look at it

Place one (`apply_edits` with `op: 'add'`) and take a picture (`capture_view` with `parts` set, `from` iso, then top). Check what a
test cannot see:

- the model sits inside the footprint `get_catalog({ id, source: 'outline' })` reports; a rig's `bounds` are declared, not measured,
  so an imported model can float above or sink below them. Fix `geometry.bounds`, not the model;
- moving links turn about the right point: drive a joint from the behavior and look again.

A machine from a model that carries cargo through it needs a conveyor bed before a line can use it: other conveyors
snap to a declared bed or a port, never to a `conveys` deck, and only a bed lets the machine itself snap to a line. The guide's "A machine that conveys" has the steps (origin
at mid-deck on the deck top, `conveyor.bed: "straight"`, locked `length` and `width`). `check-part` says when a rig
conveys with no bed, when the decks are not where the bed is, and when a solid stands in the lane. Its `trial`
lines say what a case and a pallet did when set down at the infeed with the part running alone, and whether they
left by an outfeed. Read them: a load that
rests above the deck top or ends against a named link has a solid in its way; one that never moves may only be
waiting for signals the trial does not give together. When the case does not fit the lane the line says so: run it
again with the machine's own product, `--load <length>x<width>x<height>`. The model's own
rollers, drums and sprockets turn with the drive when the mesh link names them in `spinNodes`, and a belt top or a
chain slides with it in `slideNodes` (same guide section).

## 4. Prove it in a scene

Put the part where it works: a conveyor with a box on it, a sensor over a belt. Write a test that fails without
the part doing its job, and run it. Withhold the input the part reacts to, or set the param that disables it, and
confirm the test fails, so the pass is not vacuous. Keep the spec with `manage_test({ action: 'save', spec })`.

## Changing a built-in part

`save_part_definition` creates a project-specific copy of a built-in part. Other projects keep their existing versions.

In this repository, a shipped part under `examples/parts/` is different:

- Edit its `behavior.oips` or `rig.json` directly, then run `npm run build-parts`. `npm run build-parts -- --check`
  fails CI when the compiler cache is old.
- Then run `npm run parts:record`. The corpus under `test-corpus/` is append-only.

In a project part with a `part.js`, edit that file: `manifest.json` and `behavior.js` are its output. An edit
made through the MCP tools or the Part Editor changes only those two files, so copy it into the `part.js` before the
next build: `npm run check-part -- <folder>` reports the files as `stale`, and `build-parts` refuses to overwrite
them until the change is in the `part.js` (or `--force` discards it).
