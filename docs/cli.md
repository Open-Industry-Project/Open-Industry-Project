# Command-line tools

Use these commands to edit or check a project from a terminal, pre-commit hook or CI job.
See [AGENTS.md](../AGENTS.md) for development, test and build commands.
The [scene conventions](technical-overview.md) define `rotationY`, downstream (+X) and left (−Z).

For tools using `cliArgs`, `--name=value` and `--name value` are equivalent. In PowerShell,
use the first form for negative values, such as `--at=-3.6,0.8,0`.

The tools compile OIP Script in Rust and run JavaScript in the [part sandbox](part-sandbox.md).
When implementing a CLI that builds parts, call `lockDownForParts(vite)`
([cliLockdown.mjs](../scripts/lib/cliLockdown.mjs)) immediately after creating its Vite server.

## Persistent sessions

`npm run --silent core -- [project-folder | project.oip]` reads JSON requests on standard input.
Use `--schema` to print its request schema. See the [Core API](core-api.md) for
transactions, fixed steps, checkpoint branches, sweeps and language bindings.

## Parts

Write new parts in [OIP Script](part-authoring-guide.md#oip-script) in `behavior.oips`. Keep joints and hand-authored
links in `manifest.json`. The JavaScript SDK (`behavior.js` and `part.js`) is frozen at Part SDK level 63; existing
JavaScript parts still run in compatibility mode. Keep one behavior file
in a part folder. A `part.js` build also needs its own folder. The [cycle counter](../examples/oip-script/cycle-counter/)
uses a rising edge to start a timed cycle. Try its ten checkpoints at 60 Hz and inspect the tags at each step.

```sh
npm run check-part -- --capabilities
npm run check-part -- examples/oip-script/array-io --test examples/oip-script/array-io/sequence.json --checks-only --json
npm run check-part -- examples/oip-script/checkweigher --test examples/oip-script/checkweigher/sequence.json --json
npm run check-part -- examples/oip-script/accumulation-conveyor --test examples/oip-script/accumulation-conveyor/sequence.json --json
npm run check-part -- examples/oip-script/belt-transfer --test examples/oip-script/belt-transfer/sequence.json --json
npm run check-part -- examples/oip-script/profile-rail --test examples/oip-script/profile-rail/sequence.json --json
npm run check-part -- examples/oip-script/cycle-counter --test examples/oip-script/cycle-counter/sequence.json --json
npm run check-part -- examples/oip-script/shelf-rack --test examples/oip-script/shelf-rack/sequence.json --json
npm run add-part -- my-line examples/oip-script/cycle-counter --id counter --tag-prefix Line_
npm run validate-project -- my-line
```

`add-part` copies the original script to `my-line/parts/example.cycle-counter/behavior.oips`.
The prefix applies to that placement. Its inputs are `Line_Request` and `Line_Reset`.
Its outputs are `Line_Busy` and `Line_Count`.

- **`npm run catalog`** - every part: footprint / origin / conveyor ends / zones / beams at default params, PLC
  signals, params by group. A part whose solids reach more than 0.1 m past its footprint (a machine from a model, whose
  footprint is its bed) also prints how far they reach. `-- <partId>` shows one part in full with each param's range, unit and doc line;
  `-- <partId> --params length=4,...` its frame facts at those params; `--verbose`; `--json` carries every param's
  full spec. A part of your own: `-- <part-folder>` (baked as `add-part` bakes it), `-- <project-folder>` (every part
  in that project's library), or `-- <partId> --project <project-folder>` (the project's parts answer to their ids
  before the built-ins).
- **`npm run check-part -- --capabilities`** returns OIP Script capabilities as one JSON object.
  Use `npm run --silent check-part -- --capabilities` for a pipe. The compiler reports the
  syntax, operators, functions, scan order, types, limits and diagnostic codes. See `algorithms` for typed functions,
  records, arrays and loops, and `spatial` for vector, matrix and quaternion functions.
  The complete script in `snippets.laneCounter` uses indexed records to detect arrivals
  and `previous(counts)[i]` to keep an independent running total for each lane.
  It starts with 16 lanes. Set all four lengths to `10000` before using
  `verification.laneCounterSequence` as a test file. It exercises lane 9,999.
  For a `limit` diagnostic, compare `limits.inputs` and `limits.outputs` with the
  number of elements in each direction. Each output read through `previous` also
  uses one input slot per element. The [alarm memory](../examples/oip-script/array-io/)
  uses 20,001 input slots for 10,000 eyes, one reset and 10,000 feedback values.
  For an error about the [port binding budget](oip-runtime.md#budgets), read
  `verification.portBudget`. It explains how to count the tag bytes per slot.
  Nested loops must fit the total `limits.scanWork` budget as well as `limits.maxLoopBound`
  for each loop. Read `physical` for beam, lamp, joint and feedback declarations.
  See the [checkweigher](../examples/oip-script/checkweigher/) for a load cell and
  a timed sample in kilograms. Read `geometry` for shapes, transforms,
  repetitions and material options. Each entry in
  `examples` gives a folder containing the manifest, script and `sequence.json`.
- **`npm run check-part -- <part-folder...>`** - one part: manifest schema + the app's bake + its footprint, signals,
  joints, colliders. For OIP Script logic, passive OIP Script rig links and declarative components in either
  language, `--test sequence.json` runs
  [component checkpoints](part-authoring-guide.md#component-checkpoints) in a single headless simulation.
  A JavaScript folder (`behavior.js`, `behavior.ts` or `part.js`) is a `frozen` problem, since new parts are OIP
  Script. Add `--existing-js` to check a part that was already JavaScript.
  Omit `--test` to validate a part without components or rig links. For a named OIP Script controller or
  JavaScript callbacks, place the part and run `npm run test-project -- <project>` to check its behavior.
  A checkpoint patches parameters, replaces the set of driven inputs and advances
  `steps` ticks (one by default). Omitted inputs disconnect. Use `driven(eyes)[i]`
  in a script to distinguish a disconnected element from a driven `false`.
  `--json` includes the engine in `test.backend`, the assertion count in `test.checks`
  and each checkpoint's resolved ports and observed outputs. The linked engine
  processes all intervals and compatible parameter edits in one Rust call.
  The [native sampler](native-world.md#sampling-a-single-part) accepts the
  prepared intervals for an archived placement. The CLI report also includes local dimensions and
  copy counts such as `links.shelf.copies` for script-generated links and hand-authored links on passive OIP Script parts.
  Trial reports on both hosts have a 64 MiB budget, including the port tables and
  dimensions repeated for each full sample. Use `--checks-only` for wide interfaces.
  It still runs every assertion, keeps only
  readings named in `expect` and omits port details from the samples. This mode lists
  the first 20 failures and counts further failures in `test.omitted`.
  It also limits the summary to 200 parameters and 200 signals.
  When either list is longer, `paramsOmitted` or `signalsOmitted` gives the number left out.
  Located problems include a one-based
  `line` and `column`. OIP Script compiler errors in `problems` also have a stable `code`
  such as `unknown_name` or `type_mismatch`. Columns count UTF-16 code units. Fix the error
  and check again. A folder with a `part.js` is built in memory the way `build-parts` builds it and the checks run
  on that build. A manifest or behavior beside it that differs from the build is a `stale` problem: the `part.js`
  changed and was not built, or the file was edited (by hand, the Part Editor or an agent tool) and the next build
  would undo that edit. It also warns when a drawn part leaves out a host-fed param its declarations say it needs
  (a conveyor with guards and no `guardHoles`), since that fact then never reaches it (part authoring guide, "Facts
  the host fills in"). On a rig it warns about a fixed solid standing up through a conveying deck inside its lane,
  and about decks that are not where the declared straight bed is, with the offset that fixes it (part authoring
  guide, "A machine that conveys"). Under the joints it notes a gripper the script moves through two or more joints
  of its own, since the host's robot controller could run that arm from waypoints and jobs (part authoring guide,
  "Robots: let the host run the controller"). That is a note, not a warning: a scripted handler is sometimes right. The footprint, the measure, the warnings and
  the notes are `core/parts/partAdvice.ts`, which the app's `check_part` and `save_part_definition`
  agent tools answer too; a new check goes there. A name the part's author gets wrong is reported, since the host
  takes each without an error: a param the script reads that the part does not declare (also through
  `const p = ctx.params` or a destructuring), a joint, lamp or gripper the script writes that the rig lacks, and a
  model node or material a mesh link names (`node`, `keepNode`, `hideNodes`, `materials`) that the file does not have.
  A conveying rig is also tried alone: a case and a pallet are set down where cargo comes in (a straight bed's -X end,
  else a port of flow `in`, else the centre of the largest fixed level deck) and the part runs until the load leaves
  by an outfeed (the bed's +X end, or a port of flow `out` or `both`), or for as long as its decks end to end take at
  0.25 m/s, 5 to 40 s. `trial` lines say where each rested, how it moved, and whether it left by an outfeed or what it
  ended against, with how far into a lane each solid it touched stands (notes of kind `trial` in `--json`; `--no-trial` skips it). They are facts, never problems, and only
  the CLI runs them. A load that would be set down in a solid is not tried, and the line names the links it stands in.
  `--load 0.16x0.22x0.12` tries a box of that size (length x width x height, m) in place of the case and the pallet:
  the product a narrow machine is made for. The lane warnings are judged for it too: a guide that leaves the lane
  narrower than the load, or a beam lower than it, is reported.

  If the load stays still with nothing connected, the trial holds one BOOL input at a time.
  It samples up to 32 commands evenly across all eligible cells, including the first and last,
  and reports when it sampled a subset. Use `--trial-input enable` or `--trial-input 'drives[9999]'`
  to test a particular parameter or zero-based array element after the unwired run, even on a moving
  conveyor. The trial program drives the selected element TRUE and its siblings FALSE. Unknown,
  non-Boolean and out-of-range requests fail the command. `--no-trial` skips the physical trials.
- **`npm run inspect-glb -- <file.glb> [--json]`** - a model's node tree: names, local TRS, materials, subtree boxes,
  and each node's `extras` (the custom data an exporter keeps on a node; a sim-ready model may say there what the node
  is, a collider, a sensor or a joint with its limits). `--json` gives the tree to a script: per node its index, name,
  parent, local TRS, world matrix and position, bounds, materials and extras whole. With a folder (default
  `public/models`) it prints one size line per GLB.
- **`npm run import-model -- <file.step|.stp> [--out <file.glb>]`** - STEP to GLB through the app's own conversion:
  `--up z|y` (default guessed from the exporting program), `--detail normal|coarse`, `--min-part-mm <n>` (default
  10), `--no-merge`, `--json`. Exit 1 = the file could not be converted.
- **`npm run import-model -- <file.glb> [--out <part-folder>] [--id <part-id>] [--name|--description|--attribution <text>] [--update] [--force] [--json]`** - a
  sim-ready model to a part folder: a GLB whose nodes carry the rig's own fields in `extras.oip`
  ([sim-ready-models.md](sim-ready-models.md)). It writes `manifest.json` (the rig, bounds, ports and conveyor), the
  model under `assets/` and a `behavior.oips` that does nothing yet, listing the joints, beams, zones and decks it can
  drive, then runs `check-part` on the folder. `--update` brings a re-exported model into a folder that holds the part
  and keeps its behavior file, and the links, joints and ports the author added: those the folder's earlier model
  does not make, read from it again ([sim-ready-models.md](sim-ready-models.md) "The import"). It notes a model link
  the author had changed, whose change is replaced. The name, description, category and attribution follow the
  same rule: one left as the earlier model had it takes the new model's, and one the author changed is kept (the
  output says which). `--update --force` replaces the whole rig. `--name`, `--description` and `--attribution` set
  those manifest fields over the model's own. A GLB without the scene's
  `extras.oip` is refused. Exit 1 = the model could not be read as written (each problem names the node and the
  field), or `check-part` found problems.
- **`npm run import-urdf -- <robot-folder> [--root <description>] [--arg name=value]... [--out <part-folder>]`** - a
  URDF or xacro robot to a part folder through the app?s importer, with its behavior in `behavior.oips`. The CLI runs in a
  headless browser on the dev server, since COLLADA meshes and their images need its decoders. `--root` is the
  description's path inside the folder when there are several. `--arg` sets a xacro argument and repeats, and a
  failed expansion names the argument and the values it can take. `--id` (default `user.<robot name>`), `--force`
  to write into a folder that is not empty, `--json`. An arm gets the host's robot behavior, anything else New
  part's empty one. Its tools hang along the tool frame's +Z, ROS-Industrial's direction out of the flange;
  `--tool-axis +y` (or `-y`, `+x`, `-x`, `-z`) names another, for a description that says its flange normal is
  that axis. `--name`, `--description` and `--attribution` set those manifest fields, so a model under a licence
  that asks for credit (CC BY) carries it from the start. An SRDF in the folder with a `home` (or `ready`) pose for
  the arm gives the idle pose and Home waypoint, and the joints' `<limit velocity>` give Speed per joint; the output
  says where each came from. Its waypoints, jobs and tag params start empty: `edit-rig --defaults-file` gives the
  part a program it ships with. Exit 1 = the robot could not be imported.
- **`npm run edit-rig -- <part-folder...> [--links <json | @file>] [--joints <json | @file>] [--materials <json | @file>] [--defaults k=v,... | --defaults-file <file>] [--fit-bounds] [--dry-run]`** - change
  a part definition's rig by link and joint name, as the agent tool `save_part_definition`'s `links` and `joints`
  do: a field given replaces that field (a `shape` or `offset` whole), null drops it, a new name adds one. It resizes
  a model's collider without hand-editing a manifest of a hundred links:
  `--links '[{"name":"COL_Body_64","shape":{"kind":"box","size":[6,0.27,0.14]},"offset":[0,-0.13,0.52]}]'`.
  `--materials` merges into the manifest's materials by `id` the same way (`'[{"id":"film","color":[0.85,0.9,0.95]}]'`).
  JSON with line breaks goes in a file (`--links @links.json`): `npm run` on Windows ends an argument at a line break,
  and the CLI says so when the JSON it got stops short.
  The bounds follow the model: after a `--links` edit, a side of `geometry.bounds` the model now passes at rest (a
  stand under a robot, a longer tool) moves out to it, and the other sides keep their margin. `--fit-bounds` fits
  every side to the model, alone or with an edit. A part with a conveyor bed takes its footprint from the bed, so only
  `--fit-bounds` changes its bounds.
  In OIP Script, edit defaults and script-generated links directly in `behavior.oips`.
  Use `--links` only for links in the manifest. For JavaScript,
  `--defaults` sets the default of params the behavior declares, read as add-part's `--params` reads values, and
  `--defaults-file` reads them from a file (a JSON object or `k=v` pairs). An imported robot is given its taught
  program this way: `waypoints`, `waypointNames`, `jobs` and its tag params (`executeTag=CMD_Start`). Only the text of
  each `default:` in `definePart({ params })` changes; a script whose params are not written there as object
  literals is refused, as is a param it does not declare (the error lists those it does).
  Each folder takes the same edit, and its `manifest.json` and `behavior.js` are written only when `check-part` passes on the result,
  which checks each default against its param's type;
  it prints each field old -> new, then the result's warnings, marking `new:` those the edit brought. A link turned
  in its parent takes its `size` in its own axes, and the change line says which of the parent's axes those run
  along: run the edit with `--dry-run` first when resizing one, since that prints the same lines and writes nothing. A folder with
  a `part.js` is refused (make the change there and `build-parts`). A change to a link a model made is replaced by
  the next `import-model --update`. A project keeps its own copy of the part: after editing the part's own folder,
  `add-part <project-folder> <part-folder>` brings the change to it (the output names the command). Exit 1 = an edit
  did not apply or `check-part` failed, 2 = usage or IO.
- **`npm run shot-part -- <part-folder> [--pose j=v,...] [--sub-pose link=<json>]... [--focus x,y,z,r]`** - PNG views of
  one part at rest / posed, through the real renderer. `--sub-pose` poses a link as `ctx.setSubPose` does
  (`'carriage={"position":[0,0.2,0]}'`, `'slat[3]={"rotation":[0,0,1]}'` for one copy of a posable array);
  `--focus` is a close-up of a part-local sphere.
- **`npm run shot-project -- <project-folder> [--at t,...] [--when tag=value[&tag=value...][+s],...] [--until t] [--tags tag,...] [--test <file-or-name>] [--parts id,...] [--focus x,y,z,r] [--views iso,top,front,side] [--clip from-to] [--fps n] [--beside earlier.mp4]`** -
  PNG views of a project's scene through the real renderer, framed on its parts (a building is left out of the
  frame). Every view but `top` keeps the camera under the roof of the hall the parts stand in, as the app frames
  them, so a long line is seen from inside and may not fit whole; `--focus` frames one area. Written to `<project-folder>/shots/` or `--out <dir>`. A file there from an earlier run is replaced, and
  the output says which. `--at` adds a set at each sim time: the project is played, held and stepped to that time, so the cargo and
  the machines are where a test at that time finds them. `--test` applies that test's `inputs` on the way, for a
  line that waits for Start. Each input stands until the test's next one for that tag, as in `test-project`, so a
  part wired to the same tag (a push button at rest) does not write over it. `--when` pictures the first step a tag
  condition holds, so a moment is named by what the program is doing and not by a time looked up first:
  `--when PusherOut=true`, `Step=9`, `Count>=3` (also `!=`, `>`, `<`, `<=`), and `Step=9+0.3` for 0.3 s after it.
  Conditions joined by `&` must all hold on the same step: `--when "M_Belt=true&M_Arm=true"` pictures the first
  moment both machines run. Every condition is watched from the start of the run to `--until` (default: the test's duration, else 60 s), and
  one that never holds is an error. `--tags` prints those tags' values at every pictured time.
  `--parts` frames only those parts and `--focus` a sphere round a world point.
  `--clip 2-10` makes an MP4 of the run from sim time 2 s to 10 s (`--clip 10` starts at 0), for a pull request's
  evidence: the run is stepped one frame at a time (`--fps`, default 25), each frame is a clean shot of the first of
  `--views`, and ffmpeg joins them, so the clip runs at the sim's own speed on any machine and the same command makes
  the same clip. Only those shots of the editor page are captured, in a browser with no window. `--beside
  before.mp4` also writes the new clip to the right of one made before a change, as one before-and-after video.
  ffmpeg comes from `npm install` (ffmpeg-static), else `OIP_FFMPEG` or the PATH. Writes
  into `<project-folder>/shots/` unless `--out` names a folder. Exit 1 = render or run problem, 3 = the project
  does not load. A dev server reloads the page when a file under `src/` is saved. A reload during the run starts
  the whole run again, up to twice, and says so; a third one stops with that reason.
  Both shot commands start the editor's dev server, and Vite runs one per checkout. While `npm run dev` is up, point
  them at it: `OIP_SHARED_PORT=5173 npm run shot-part -- ...`.
- **`npm run build-part-sdk`** - regenerates `packages/part-sdk` from src/core, refusing output that doesn't compile;
  `-- --check` is the CI gate. It fails if the frozen JavaScript callback surface changes (`JS_SDK_FROZEN_LEVEL` in
  `src/core/parts/partSdk.ts`), or when manifest/OIP types change without raising `PART_SDK_LEVEL`
  (recorded in `packages/part-sdk/levels.json`, docs/part-sources.md).
- **`npm run build-parts [-- <dir | path>...]`** compiles the catalog's `behavior.oips` files and
  the blank part template into a cache. Pass a project folder to build a JavaScript `part.js`
  (docs/part-authoring-guide.md "Writing a Part as One part.js"). A source is one `definePart` holding `manifest`,
  the params, `rig(params)` (or a static `manifest.geometry`), `geometry()` and `step()`, importing other modules by
  relative path. From it this writes the behavior (the imports joined in, comments kept, `manifest` / `rig()` and
  unused helpers left out: scripts/lib/bundlePart.mjs) and the manifest (src/core/rig/rigCompile.ts turns each number that follows a param into a
  ref: a straight line in one param, a straight line between two flat ends (the ref's `min` / `max`), a product of
  two params plus a constant (`mulParam`), a sum of a line in each of two params (two refs, the second `plus`), or a
  product plus a line in one of the two (a chain bank's `(chains - 1) × distance + lane`, also two refs), on a
  link offset or rotation, a box, cylinder, grip zone or detection zone size, an array step, a leg row's frame depth, a
  joint's limits (`minParam` / `maxParam`, the static limit the widest over the range; no sums) or a bounds field
  (`bounds.params`); it refuses one it can't express and passes through any ref `rig()` writes itself).
  - A bare name selects `examples/parts/<dir>`. Edit `rig.json` and `behavior.oips` directly.
  - A path (anything with a slash) is any folder holding a `part.js`: a project's `parts/<slug>/`, a library's source
    folder. There the files are `manifest.json` and `behavior.js`, the names the app reads (docs/projects.md), and a
    project keeps shared modules in `parts/_shared/`, which the folder sync never writes or removes. The app edits
    such a part through those two files (the Part Editor, the agent tools), so the build refuses to overwrite a file
    that differs from the build and is newer than its sources: move the change into the `part.js` first, or pass
    `--force` to discard it.
  - In a folder with a `part.js` both files are output: edit `part.js`, never them. They carry no header saying so,
    because the same text ships in every project's copy, where it is the file to edit. A folder with no `part.js` is
    hand-authored and edited in place.
  - `-- --check` writes nothing. Without a path it is the CI gate: it fails when the compiler cache of the built-in
    scripts is old. With a path it fails on a file that differs from the build of its `part.js`, and names the source
    to edit.
- **`npm run build-library -- <out-dir> --id <library-id> --name <name> (--from <dir> | --category <c> | --part <id>...)`**
  - packs parts as a part library (docs/part-libraries.md): an `index.json` beside one `.oippart` per version, models
  and textures inside each file. `--from libraries/<name>` packs a library's own sources, one part folder each, with
  its `thumbnail.webp` and `description.txt`; `--category` and `--part` pack built-ins. A new version must already be
  in the old-parts corpus (`npm run parts:record`). Append-only: an unchanged part gets nothing new, a changed one a new version. Every
  version is read back the way the app installs it before anything is written. `--dry` writes nothing. `--listed
  --namespaces <file>` packs the parts repository's `parts/` as the listed library: the listing rules of
  `core/parts/partSubmission.ts`, each part's publisher from its id, each new
  version's behaviour digest recorded in the index instead of a corpus entry, the realm locked down while parts run,
  and a part whose folder is gone dropped. The index it writes is unsigned.
- **`PART_LIBRARY_SIGNING_KEY=<pem> npm run sign-library -- <index.json> [--published <index.json>]`** - signs a
  library index with the project's key (core/librarySignature.ts), checks the signature, and says when the key is not
  one this build trusts. Runs no part code, so the CI step that holds the key never runs a part. With `--published`
  (the index the bucket serves now) it signs only an index that appends to it (`checkLibraryAppend`) and whose new
  files hash to the names they are listed under.
- **`npm run library-key -- --repo <owner/name>...`** - makes the project's signing key: the private key goes to each
  repository's `PART_LIBRARY_SIGNING_KEY` Actions secret through `gh secret set` and nowhere else, and the public key is
  added to `src/core/librarySigningKeys.ts`, to commit. Run again to add a key beside the old one.
- **`npm run check-submission -- <parts-dir> --namespaces <file> --author <login> [--orgs <a,b>] [--part <id>...]
  [--pr-body <file>]`** - the parts repository's pull-request check, and what an author can run first. Each part is
  built, checked against the listing rules and its namespace, and run alone at its defaults (twice) and at each
  setting's extremes, in a child process capped at 1.5 GB and 120 s, in the SES sandbox; this process runs no part
  code. `--pr-body` requires the rights line ticked. Exit 1 lists every problem.
- **`npm run library-corpus [-- --index <url>] [-- --no-run]`** - downloads every listed version from the official
  libraries (by hash, into `.cache/library-corpus/`), checks each index's signature, and runs
  `src/sim/libraryCorpus.test.ts` on them: each must install and behave as it did when listed. CI runs it.
- **`npm run sdk-usage [-- --all | --json]`** - how many first-party parts use each thing the Part SDK lets a part
  say, read from the schema + index.d.ts. Unused and one-user entries are the ones to review.
- **`npm run retired-kinds [-- --db <collab.sqlite>]`** - whether a `RETIRED_SHAPE_KINDS` entry may be deleted yet:
  grace period read from git, plus a scan of a collab-db backup for rooms still holding it.

## Editing a project from the command line

Never hand-edit scene.json; these go through the same checks the editor does.

- **`npm run add-part -- <project-folder> <built-in id | own part id | part-folder> [--params k=v,... | --params-file <file>] [--tag-prefix P] [--id <id>] [--at x,z | x,y,z] [--rot <deg>] [--tilt p,r]... [--place]`**
  - The options after a part apply to that part, and place it: a part given any of them is placed without `--place`.
  - It writes the folder's `AGENTS.md` (the project's own guide: its tags, part extents and file formats) from what
    it saved, as `snap-part --write`, `edit-part`, `remove-part` and `duplicate-parts` do.
  - `--at x,z` rests the part on the floor there by the editor's drop rule (its underside on the floor, a legged deck
    at its stand height), as does a placed part with no `--at`. `--at x,y,z` puts its origin exactly there, and a
    legged deck's stand (a belt's `standHeight`) is set so its legs reach the floor, unless `--params` gives it.
  - `--tilt p,r` pitches the part about its own X and rolls it about its own Z, in degrees, after the yaw (a photo
    eye aimed down is `--tilt 90,0`). The run builds a rig's beams, zones, bodies and decks at the tilt. Slope a
    conveyor with its own params: its joins, guards and flow are worked out level, and `check-layout` says so.
  - `--params` values are checked against each param's declared type, and a given value is never written over. One
    that needs a switch setting turns the switch and says so (`speedFpm=200` sets `fpmUnits=true`). One equal to
    what the part already has is printed as not stored. A list is one comma-joined value:
    `--params 'boxColors=#e33,#3e3,width=1'`. Any text with commas in it is written the same way, with no escape:
    a piece with no `=` continues the value before it (`mixAttribute=metal,code`), and a backslash before a comma
    is refused. A value that parses as JSON is read as JSON, so a `numberList` is
    written as one: `--params 'segments=[[3,0],[1,10]]'`. A spawner's product may be any cargo part the project
    holds or the app ships (a built-in is copied in), and the product's own params are given one at a time under
    the settings param, which needs no quoting in any shell:
    `--params product=oip.pallet,productSettings.size=1200x800,productSettings.mass=100`. Each is checked against the
    product's param of that name.
  - `--params-file <file>` reads the same text from a file (a JSON object or `k=v` pairs; a UTF-8 byte order mark
    is dropped), as edit-part and `snap-part` also do. Use it for a value the shell would change on the way, such
    as a text param with line breaks (a robot's `waypointNames`, one name per line). Windows PowerShell 5.1 strips
    the double quotes inside an argument it passes to a native command, so `'names="A\nB"'` arrives as `names=A\nB`
    and is stored with the two characters `\n` (add-part and edit-part warn about it). `npm run` on Windows goes
    through cmd.exe, which ends the command at a line break inside an argument and drops the rest with no error.
  - `--tag-prefix P` puts P before every tag the part's tag params name, its own default included
    (`--tag-prefix MD_`: `M_Run` becomes `MD_M_Run`), so a machine whose part names its own signals becomes one
    station's in one step. An empty tag, a direct address (`%IX0.0`) and a tag already starting with P are left
    alone; a tag `--params` or `--params-file` gives is taken as given. The output names each tag left alone for starting with P, since
    a machine's own `MD_Detect` under `MD_` stays `MD_Detect` and a program reading `MD_MD_Detect` reads nothing.
    add-part also lists the tag params left empty, such as an imported robot's, which has no tag names: name those
    in `--params`. edit-part takes it too, for a part already placed.
    The prefix applies to the local name. For example, `Cell::Eye` becomes `Cell::MD_Eye`.
  - All or nothing: any bad part or value writes nothing and lists every error.
  - A built-in needs only its id (checked, then placed); an authored part is baked and added to the library. Creates
    the project if missing. A part in the project's `parts/` is named by its id, listed or not. A folder already in
    `parts/` is listed, not copied, and moved to `parts/<id>/` (with its `part.js`) when it has another name.
  - A part folder whose part the project already holds replaces the project's copy (its manifest, behavior and
    assets), and says which files changed. It refuses to copy a JavaScript part over an OIP Script part or vice
    versa. This is how a part changed in its own folder (`edit-rig`,
    `import-model --update`) reaches a project. Given with no options after it, it places nothing; with `--at` or
    another option it also places one more.
  - `building` places the building (at most one per scene; id `bld_1`; `--at x,z` is its floor centre). Its
    `--params` are the ones edit-part takes on it.
- **`npm run edit-part -- <project-folder> <partId> [--params k=v,... | --params-file <file>] [--tag-prefix P] [--at x,y,z] [--rot deg] [--tilt p,r] [--name text] [--docks]`** -
  Changes a placed part and moves its soft-parented children with it. The command uses the same parameter
  checks as `add-part` and prints the old and new values. When `--at` changes deck height, the legs adjust to
  keep their feet on the same surface, as in `snap-part --write` and `apply_edits` (`update` with `onto`/`snap`).
  - On the building: `lengthSections`, `widthSections`, `heightSections`, `columnSpacing`, the wall `rules` as a JSON
    list (`rules=[{"wall":"dock_door","run":1,"gap":0,"count":3,"start":19,"doorCount":2,"trailer":true}]`; a bad
    field is refused, not clamped) and `openDoors`, the dock doors that start open (`openDoors=19:0,19:1`). A door
    the rules do not cut is refused, and open doors a rules or size change removes are dropped and listed.
  - `--docks` prints which perimeter cells each wall holds (what a rule's `start` counts) and every dock door with
    its key, wall, position and state. Alone, it writes nothing.
- **`npm run remove-part -- <project-folder> <partId...>`** - takes parts out of a project's scene. A part
  soft-parented under a removed one goes with it, as Delete in the editor does. It names every part left that still
  refers to a removed id in a param (a spawner held with a removed conveyor).
- **`npm run duplicate-parts -- <project-folder> <partId...> --offset dx,dy,dz [--rename Old=New,...] [--tag-suffix S] [--id-suffix S] [--strict]`**
  - copy a station. Its subtree comes along, parent and partRef links inside the group follow the copies, links
  outside are kept, and tags are renamed. Defaults participate unless the field is explicitly blank.
  `--tag-suffix _B` changes `Cell::Eye[9]` to `Cell::Eye_B[9]` and leaves direct addresses alone.
  A second writer of a tag is a warning that `--strict` fails. This includes a scalar writer wired
  to a cell of an output array. Seam geometry
  is re-derived on load by core/scene/sceneResolve.ts, so there is nothing to copy.
- **`npm run snap-part -- <part> --onto <host> [--host-params k=v,...] [--host-at x,y,z] [--host-rot deg] [--at x,y,z [--local]] [--port <name>]`**
  - where the editor's snap engine would seat a part on a host with the params and pose you give, in world
  coordinates plus the host's frame. `--port` seats a conveyor's end on the host's declared port of that name
  from anywhere (`npm run catalog -- <host>` lists them); it also works with `--project` and `--host`. `--at` is the mover's origin, which `npm run catalog -- <id>` locates (e.g. a
  belt's tail).
- **`npm run snap-part -- <part | placed id> --project <folder> [--host <id>] [--at x,y,z [--local]] [--rot deg] [--port <name>] [--params k=v,... | --params-file <file>] --write [--id <id>]`**
  - seats it against that project's placed part and writes the edit through core/snap/snapCommit.ts, the editor's own
  commit: pose, fitted params on both parts, attach parent. Guard openings, railing gaps and lifts are derived from
  the scene on load, never written. A new part is proposed at `--at` (default: the host's centre); a placed part
  being re-seated is proposed where it stands, at its own yaw, unless `--at` / `--rot` say otherwise. Without
  `--host`, a new part needs `--at`.
  - a device that mounts on a `face` (a push button, an HMI) seats on a face of the host's footprint box. A point
  over the host, at its top or above, takes the top, and the device lies face up. A point beside the host, or under
  its top, takes the nearest side. The `face` line of the report names the face it took (`top`, `+X`, `-X`, `+Z`,
  `-Z`, in the host's own axes). To put several devices on one side, give each a point beside that face, outside
  the host.
- **`npm run solve-robot-pose -- <project-folder> <robotId> --at x,y,z [--free] [--yaw <deg>] [--from <n> | --start a,b,...] [--waypoint <n>] [--json]`**
  - the joint row that puts a placed robot's grip point at a world point, by the MCP tool `robot_pose`'s
  solver (core/robot/robotPoseSolve.ts). The tool points straight down unless `--free`. It answers only an arm
  configuration that passes through nothing, judged as `check-layout` judges a robot: the pose, and the moves the jobs
  make into and out of waypoint `--waypoint` (default `--from`), with the load under the tool where a job carries
  one. Of the clear ones it keeps its start's: waypoint `--from`, a row given with `--start`, or the idle pose. So
  elbow up stays elbow up and the wrist keeps its side, and `--start` with an elbow-up row teaches an elbow-up pose,
  unless that configuration cannot reach the point or passes through something; the report says which (`changedFor`
  and `avoided` in `--json`). When every configuration that reaches the point passes through another part, it prints
  the least bad with what it hits (`clear: false`, `passesThrough`) and exits 1: move the robot or the point. Exit 1
  when not reached. It writes nothing: put the row into `waypoints` with
  `edit-part`. Without `--at` it prints where the grip point is for `--row`, waypoint `--from`, or every waypoint.
  Each pose it prints is also checked against the other parts' solids, as `check-layout` checks a robot's motion: a
  line beginning `!` names each arm link and the solid it stands in (`passesThrough` in `--json`).
- **`npm run rename-tag -- <project-folder> <from> <to> [--pou <name>]`** - rename a PLC tag in the program files and
  every part wired to it, the PLC panel's rename. `--pou` names the POU that declares it (none = a top-level tag). A
  name that would collide is refused with the reason. Tests are not changed; it warns about each one that still
  names the old tag.
- **`npm run set-program -- <project-folder> <file.st...>`** - make the project's program of these files, joined in
  the order given. It is checked as check-st checks it and nothing is written on an error; then it is saved as the app
  saves it: one file per POU under `plc/`, named for the POU, and project.json's `program` list. A file the old list
  named and the new one does not is removed; a given file in `plc/` that is no longer in the program is named.
- **`npm run add-module -- <project-folder> <module.wasm> <manifest.json> [--name <name>]`** - put a program compiled
  outside the app into the project, to run in place of its program text (docs/projects.md "A compiled program"). It is
  checked as Play checks it and not run. `-- <project-folder> --remove` takes it out.
- **`npm run check-module -- <module.wasm> <manifest.json> [--stamp]`** - whether a compiled program conforms to the
  controller module interface ([controller-module.md](controller-module.md)): what it exports and imports, where its
  variables are, and, run on a worker that is ended if it hangs, that it goes by the clock it is given and gives the same
  run twice. It warns of a task that seems to skip calls. `--stamp` writes the module's hash into the manifest first.
- **`npm run assign-io -- <project-folder> [--list <io-list.csv>] [--poll <inputBase>,<outputBase>]`** gives eligible
  top-level scalar tags an I/O address (`Eye AT %IX0.0 : BOOL`) and rewires their parts. `--list` reads a CSV
  with tag names and addresses. `--poll` sets the input and output register bases for a PLC the simulator polls.
  The report identifies array ports and indexed paths that stay wired by name. Connect a 10,000-element
  array port to `Eyes` for `Eyes : ARRAY[0..9999] OF BOOL`, or a scalar port to `Eyes[9999]` for one cell.
  To expose a cell at a register or bit address, declare a separate scalar point and copy the value in the
  PLC program in the required direction. `-- <project-folder> --export [<file.csv>]` lists addressed points
  without editing the project. Reimport with the same register bases. A blank `Tag` is left alone when its
  address is already wired directly and has no PLC symbol. Other missing names are reported by line.
  The reader accepts comma, semicolon and tab separators and quoted multiline fields.
  A double word uses two registers. Assignment and import reject a `REAL` part signal paired with a
  `DINT` variable, or the reverse, because the two types encode the value differently.
  Both assignment and import check the selected Modbus target. Its bit or register offsets run from 0
  through 65,535 within each area. Named PLC signals and OIP arrays have separate resource budgets.
  Run `npm run verify-engine -- scripts/verify-engine/oipAddressing.test.ts` to check project reload,
  scalar assignment and CSV round-trips alongside two 65,537-element ports, including element 65,536.
- **`npm run machine-ports -- <project-folder> [--connect <request.json> | --disconnect <id> | --port <port-edit.json> | --plc <assignment.json> | --link <link.json> | --parameter <parameter.json> | --configure <values.json>] [--write]`**
  prints the project's machines, local port definitions, world poses, PLC signal declarations, connections, links and
  issues as JSON. Use `npm run --silent machine-ports` to omit npm's header. An edit previews the result in memory.
  For `--plc`, supply `{"root":"cell","name":"Packing"}` using the machine's actual root id. A new name creates
  a virtual PLC, an existing name shares one and `$project` selects the project PLC. To use an existing program on
  that PLC, include its unassigned instance name, e.g. `{"root":"cell","name":"Packing","local":"Main"}`.
  The target arrays must cover every wired index, including equipment outside the machine. For bounds
  expressed using constants, the PLC compiler resolves the range before the assignment is applied.
  Without `local`, moving a machine to another PLC copies its program and checks for conflicting definitions
  and references to private globals. The original PLC keeps its program. For `--connect`, optional
  `delayMs` adds a transport delay each way between different PLCs. See [virtual PLCs](scene-composition.md#virtual-plcs).
  Add `--write` to apply it and see the changed files in `written`. Exit 1 means the edit was refused or the
  assembly has issues. Exit 2 indicates a usage or file error.
  - Each machine's `arrays` lists the local name, element type, direction (`dir`), inclusive `lo` and `hi`
    bounds and an optional field suffix. Use exact names and signed decimal indices. The following
    examples assume machines named `West` and `East` with matching `Tx` outputs and `Rx` inputs.
  - For `--link`, supply `{"from":"West.Tx[65536]","to":"East.Rx[-1]"}` to connect those cells directly.
    Use `{"remove":"East.Rx[-1]"}` to remove the direct link driving that input. Links belonging to
    machine port connections are removed with `--disconnect`.
  - For `--parameter`, supply a root and [machine parameter](scene-composition.md#machine-parameters).
    For example, `{"root":"cellWest","parameter":{"name":"Bias","kind":"number","default":1,"value":3,"targets":[{"kind":"plc","variable":"Rx[65536]"}]}}`
    exposes one unused input on that placement. Include `previousName` to replace an existing definition
    or use `{"root":"cellWest","remove":"Bias"}` to remove it.
  - For `--configure`, supply `{"root":"cellWest","values":{"Bias":7}}` to change a placement's current
    settings while keeping its defaults and PLC source.
  - For `--connect`, use the two root ids and port names from inspection. For example, after disconnecting the
    pair in the unpacked [Carton transfer example](../examples/machines/CartonTransfer.oip), save this request
    as `join.json` and run `npm run machine-ports -- <project-folder> --connect join.json`.

    ```json
    {
      "a": { "root": "grp_1", "port": "Outfeed" },
      "b": { "root": "grp_2", "port": "Infeed" },
      "physical": true,
      "logical": true
    }
    ```

    `physical` moves machine B and its children to meet A. `logical` wires matching PLC signals. Set either to
    `false` to skip that step. An optional `mappings` array of `{"from":"Feeder.ProductAvailable","to":"Receiver.ProductAvailable"}`
    entries supplies the complete set of links instead of the automatic matches. `--disconnect` takes a connection
    id such as `join-1`, removes its links and leaves both machines in place.
  - For `--port`, give a root and a port definition. For example,
    `{"root":"grp_1","port":{"name":"Status","signals":[{"name":"Busy","variable":"Waiting"}]}}`
    exposes the feeder's `Waiting` output as `Busy`. Include `previousName` alongside `root` to replace or rename an
    existing port. Use `{"root":"grp_1","remove":"Status"}` to remove an unconnected one. A port's `physical`
    object uses local XYZ coordinates in metres and rotations in radians about its `anchor` part or the machine
    root. Local +X points out and +Y points up.

## Checking a project

- **`npm run validate-project -- <path>`** - the document loads; lists what loading repaired, `--strict` fails on it.
  `--write` removes from a project folder's scene file the param keys loading drops (one a part's newer version no
  longer declares) and changes nothing else.
- **`npm run check-st -- <path...>`** - checks `.st`, `.ld`, `.sfc` and `.fbd` source. In a project folder, the checker groups files by PLC
  and reads each PLC's files in the order its `program` list gives. Two devices may each have a `Main.st`.
  Each error points to its file and line. A PLC source file found in a project folder that the
  manifest's `program` does not list is not checked, and a note names it: the project does not run it (`set-program`
  lists it). Named on the command line, such a file is checked alone.
- **`npm run check-wiring -- <path>`** - tags connect. A project folder or `.oip` includes the machine
  interfaces and each device's local I/O, such as `Feeder::Main.Ready`. A tag a test checks counts as read
  and one a test input drives counts as written. `--strict` fails on warnings.
- **`npm run check-layout -- <path> [--strict] [--graph] [--json]`** - parts that declare they seat on something actually do. It reports
  disconnection, not collision: a naive overlap test flags 303 pairs on the correct demo scene (src/core/checkLayout.ts
  explains). Its collision checks are a part standing in an interior building column (src/core/building/buildingColumns.ts)
  and, as a warning, a part's fixed solid standing in another part's conveying lane (a pedestal or a frame placed over a
  conveyor's edge, which cargo runs into; a part that seats on a host, such as a sensor, is left out). A lane is a
  rig's `conveys` decks, or a drawn conveyor's bed (a built-in belt), and a part's reach is its solids, so a machine's
  operator panel well outside its bed is checked. A solid hung over the lane counts when its underside is lower than
  the tallest product that reaches that conveyor: one a spawner or a magazine on the same line names, at its stored
  settings. With no product known, only a solid within 5 cm of the lane's top counts.
  It also warns, and `--strict` fails, when a conveyor's end meets a spur's side (a spur takes end joins only, so its
  guard stays closed there), when a conveyor's end stands close to another's and is not mated to it (a gap, a
  height step or a few degrees: the snap engine is asked where the part would seat, so a pose typed in passes when
  it is the pose the snap gives), when a conveyor is pitched or rolled (the run builds a rig's beams, zones,
  bodies and decks at a part's tilt, but a conveyor's joins, guards and flow are worked out level), and when a box spawner drops onto a belt the program starts and stops without being held
  with it by `conveyorId` + `keepSpacing`: boxes stack on the stopped belt. A spawner on a run tag of its own that drops
  On each enable is dispensing to order (a load put on a waiting pallet) and is left alone. It warns too when two conveyors are mated
  end to end and both discharge there. It warns when a robot's arm passes through another part's solids (a conveyor's
  deck, frame or guard) at its idle pose, at a waypoint, at a slot of its pattern or on a move its jobs make, sampled
  so that no point of the arm or its load travels more than 2 cm between two samples wherever it comes near a solid
  (src/core/robot/robotClearance.ts): the run moves an arm through a solid without stopping, so no test
  shows it. The arm is the collision boxes of the links its joints move, or, for an arm with none (one drawn from a
  model), a slim box from each joint to the next. On a move made while a job's grip is closed, the load hangs from the
  grip point along the tool's approach: the tallest product of the lines the robot picks from (on the line graph,
  without the robots' own joins), its plan a square of its longer side. A job's first move is taken from the idle
  pose and from where each job ends. A Move by index uses its base waypoint. The check fails when a
  spawner's Product does not name a cargo part in the project. `add-part`, `edit-part` and the agent
  tools also reject that setting. `--graph` prints the line as a graph (src/core/flow/lineGraph.ts).
  Each row shows one join, `from -> to`, in the direction cargo travels, with its kind (`end`, `merge`, `divert`, `port <name>`,
  `carries`, `feeds`, `sinks`, `picks`, `places`) and where the two meet, then the conveying parts nothing feeds and those that feed
  nothing. A part that makes cargo is joined to the conveying part it drops onto, and one that removes cargo to each
  conveying part its volume reaches, so a lane listed under "feeds nothing" has no sink and no neighbour. A robot is joined to the conveying part under
  each point where one of its jobs takes cargo or lets it go; a part that moves a gripper from its own script is
  listed as carrying cargo by its own program. Only seated parts
  are joined, so a conveyor missing from a join it should be in is not mated. `--json` always carries it as `graph`.
- **`npm run test-project -- <folder>`** - control logic behaves. Exit 1 = a check failed, 3 = the project or a test
  could not run. `--only` takes an exact file or test name and falls back to a substring only when nothing matches
  exactly, or a path to one spec file anywhere (`--only controls/x.test.json`, for a control kept out of `tests/`).
  `--cargo 5,10` lists where every box is at those times, with its tilt, heading, velocity and what it touches
  (a part with several solids is named with the link, `wrapper (frame)`). Deforming parcels also report
  `shellBounds` with current world `min` and `max` in metres. Prefer `passed` + `color` probes, tag-vs-tag
  checks and `from`/`until` windows over exact counts at exact times. See [project tests](project-tests.md).
  Each test reports its speed. Use `--jobs <n>` to limit parallelism or `--jobs 1` to run tests in sequence.
  **`--list` edits `project.json`.** It registers unlisted `tests/*.test.json` files before running the tests,
  so the editor can run those files too.
  Play, project tests and `check-flow` use the same [automatic physics plan](guided-physics.md).
  Each worker binds the selected tests to the Rust world once. `timing.linked` in a JSON
  report identifies tests that ran there, including any traces and cargo samples.
  A JavaScript callback, a controller module or an unsupported layout loads the script host
  on demand. It reuses the compiled layout for subsequent tests of the same project.
  `--module prog.wasm` runs a controller module in place of the project's program, and `--junit report.xml` writes
  JUnit XML for CI. `npm run build-test-project` builds the same command into one file that runs with Node alone
  (packages/test-project, [project-tests.md](project-tests.md) "The standalone runner").
- **`npm run --silent sweep-project -- <folder | project.oip> <variants.json | ->`** runs independent
  experiments on one project without editing it. Give a JSON array in a file or use `-` for stdin. Each entry needs a
  unique `name`. Optional `params` maps placed part IDs to parameter values, checked as in `edit-part`.
  For example, save the following as `variants.json` and run the Jam Detection test to compare sensor timing.

  ```json
  [
    { "name": "baseline" },
    { "name": "faster", "params": { "belt": { "speed": 1.5 } } },
    { "name": "more cargo", "params": { "belt": { "speed": 1.5 }, "infeed": { "boxesPerMinute": 40 } } }
  ]
  ```

  ```sh
  npm run --silent sweep-project -- examples/projects/jam-detect variants.json --jobs 2 --test examples/projects/jam-detect/tests/flow.test.json --trace Eye --cargo 3,6
  ```

  `--test` reads a test file relative to the working directory and runs its timeline and checks for each variant.
  Without a test the project runs for `--seconds` (default 10) with no operator inputs or assertions.
  `--trace` lists comma-separated tags and `--cargo` lists snapshot times in simulated seconds.
  Each variant compiles its own physics plan. Compare hashes only for the same engine and layout.
  A variant may append `inputs`, `uses`, `actions` and `faults` in the [project test format](project-tests.md).
  Times are in seconds from the start of the run. Entries from `--test` come first when times tie within an
  array. All variants use the same checks. Without `--test`, use `--seconds` to measure a run without checks.
  For example, try these variants with the Jam Detection command above.

  ```json
  [
    { "name": "baseline" },
    { "name": "operator stop", "inputs": [{ "at": 7, "tag": "Stop", "value": true }] },
    { "name": "blocked eye", "faults": [{ "at": 5, "kind": "sensorStuck", "part": "eye", "value": true }] }
  ]
  ```

  The project is read once. Each worker owns its sandbox, part registry and solver. Eligible OIP Script
  variants reuse the linked Rust plan while the layout and program stay the same. Script-capable conveyor
  runs on the same worker can [share a verified start](unified-engine.md#experiment-branches) for late
  interventions. Each variant has independent state. `--jobs` sets 1 to 8 workers, defaulting to half the available CPU count
  rounded down, at least one and at most four. External controller modules are unsupported here.

  Stdout is one JSON object. Its `results` follow input order and include `measurements` (counts, rates and cycle
  time), final `worldHash` and `plcHash` for drift checks, flow event counts and any requested checks or samples.
  Flow events alone never fail a run. Exit 0 means all variants passed, 1 a check failed, 2 the sweep could not
  start or complete, and 3 at least one variant could not run. A bad parameter gives an `error` on that row and
  the other variants still run.
- **`npm run check-flow -- <project-folder> [--test <name>] [--seconds N] [--input Tag=v@t] [--json]`** - what
  physically happened on the line: bodies spawned inside a solid, boxes dropped or lost, tipped, eye flickers with the tags that toggled, boxes still
  on a running conveyor. `--test` runs the selected test's inputs, uses, actions and faults without its checks.
  Select it as for `test-project --only`. The "flow facts" line gives the command. When `--seconds` shortens
  the run, events after the last simulated input step are skipped. The report keeps the original input list.
  A row former's stall can reflect normal accumulation. Flow events alone never fail a test.
  `test-project` prints the same facts before a failure ([project-tests.md](project-tests.md) "Flow facts"). The tracker (core/flow/flowFacts.ts,
  run every step by sim/flowFacts.ts) only reads, so a bench-sim fingerprint must not move with it.
  `new SimWorld(..., { flowFacts: false })` turns it off for an A/B run.
- **`npm run bench-oip-script`** times the native Rust and Wasm device
  kernels for 1,024 small parts and for 10,000 input and output pairs.
  It checks the results after each sample. Use `-- --quick` for a short
  run.
- **`npm run verify-oip`** needs `npm run native:headless:build` first.
  It checks [PLC and part execution](oip-runtime.md) with recordings and seeks
  on complete 10,000-channel projects. The mixed-type case checks independent
  state and local feedback for two placements of one program. The same command
  runs all [OIP examples](../examples/oip-script) through both engines and
  compares the sampled fields after every interval. A routing test checks
  indexed writes, feedback and unbound inputs against calculated values
  up to 10,001 elements. Additional cases check dynamic PLC text conversions,
  the fault location for an invalid calendar value
  and replay of the converted values. The SDK comparison checks each tag
  change through a 200-step, 10,000-channel loop in the script worker,
  Wasm and native Rust.
- **`npm run bench-oip-world`** compares complete native and Wasm steps for a
  sensor and six workloads with 10,000 input and output pairs. A settled array
  runs with the PLC at 100 Hz and at 10 Hz. A third case uses the previous
  sensor sample on the same part. Other cases change just element 9,999,
  the entire array or all 10,000 separate scalar signals. Build the native executable
  first with `npm run native:headless:build`. Each batch compares both
  checkpoint hashes. Use `-- --quick` for three short batches and `-- --json`
  for machine-readable results. For your own project run
  `oip-headless --project path.oip --benchmark 7 --steps 1000`. This warms up
  for one simulated second and measures seven consecutive 1,000-step batches.
- **`node scripts/bench-oip-frames.mjs`** compares full and compact editor frames
  from the Wasm engine for settled arrays, one change and 10,000 changes.
  A second set of runs uses two controllers with 10,000 inputs and 10,000
  outputs each. The benchmark checks the decoded part tags, PLC inputs,
  outputs and binary watch values after each step. `publishedMs` measures a
  compact frame through publication. `fullMs` and `compactMs` also include
  materializing the named part and PLC values. Byte counts cover the JSON
  header and exclude binary poses and watches.
- **`node scripts/bench-plc-links.mjs`** measures the editor's exchange with the
  Rust Modbus server on a one-pair device and a 10,000-pair device. It times
  settled frames, repeated writes of the same value, single coil changes and
  single sensor changes. It checks publication counts, replies and Watch
  values. It uses an in-memory socket and excludes network latency.
- **`cargo test --release --manifest-path engine/world/Cargo.toml --test steady_scan slide -- --include-ignored --nocapture --test-threads=1`**
  measures native world steps with 1, 256, 2,048 and 10,000 moving slides.
  The fixture publishes commands in reverse joint order and reports median step
  times over five batches after warm-up. It uses a compiled plan with a shared
  run command and no PLC. The 256-slide test also checks every solved position
  and counts heap allocations during movement.
- **`npm run bench-sim -- <project.oip | folder> [--label before]`** times the linked Rust engine
  and uses the script worker when the standalone loader declines a project. Select a host explicitly
  with `--engine linked` or `--engine worker`. The linked host measures solver, PLC, binary motion
  and remaining step work. The script worker exposes additional part and PLC phases. Use
  `--warm 10 --seconds 60 --reps 3` to set the simulated warm-up, measured interval and repetitions.
  `--json` includes the final checkpoint (step, world and PLC) common to both hosts. Compare host-specific
  fingerprints at the same step rate and scan period. Repetitions must agree. Runs append to
  `.bench-sim/results.jsonl`.
- **`npm run bench-industrial`** runs the [120 Hz palletizer](industrial-physics.md#how-to-reproduce-the-measurement)
  in linked WebAssembly, checks the twelve project conditions and follows all fifteen cases through pickup and delivery.
- **`npm run verify-engine`** compares indexed execution with named SDK calls to the same Rust component operations.
  It checks the demo, three factory sizes, 1,000 encoders, 500 reversing drives with shared and distinct
  acceleration times, 200 mixed stations, 300 blade stops in two groups and 200 mixed actuators.
  **`npm run bench-engine`** times both paths with local frame publication. See the [engine contract](unified-engine.md).
- **`npm run bench:rust-part`** compares [a standalone Rust blade stop](unified-engine.md#standalone-rust-part-benchmark)
  with OIP Script. It needs Rust with the `wasm32-unknown-unknown` target.
- **`npm run profile:demo`** runs the demo headless at 120 Hz with 60 local frame publications per second.
  A 90-second warmup ranks individual scripts and rigs and checks that a row and layer form.
  Two more 90-second passes measure parts, physics, PLC, upkeep and their contributions on the slowest
  5% of steps. The profiler ranks ticks by total time and compares mean phase costs near the median
  (p45?55) and p95 (p94?96). It counts which phase rose most on each slow tick and how often the same
  tick was slow on both passes. It also groups timings by publication, active rigid bodies and simulation
  time. Each pass must finish with the same world and PLC hashes. Upkeep includes local frame encoding.
  The pre-publication p95 uses elapsed time through the end of each simulation step. Browser transport,
  the PLC watch panel and rendering are outside these timings.
- **`npm run bench-world`** uses the editor in Chromium to measure simulation,
  frame preparation, worker delivery, CPU time, memory and GPU submission.
  The [workload guide](world-motion.md#reproducing-measurements) describes the
  palletizer, factory networks, arms, stops and moving parcels. Results go to
  `.bench-sim/world.jsonl`. Use `WORLD_WEBGL=1` for the compatibility path and
  `WORLD_ALLOCATIONS=1` for a separate JS allocation sample.
- **`npm run bench-factory`** measures a repeatable factory at 500/100, 2,000/500,
  5,000/1,000, 10,000/2,500 and 25,000/5,000 installed components/boxes. Each
  lane has ten 2 m roller conveyors and ten diffuse sensors. A 10 ms Structured
  Text program reads the sensors and commands the drives. Idle stops the drives,
  production runs at 0.6 m/s, and congestion packs boxes against an opposing drive.
  The default run covers 500 and 2,000 components. Set `FACTORY_EXPAND=1` for all five
  sizes. The headless engine warms up for 60 ticks and measures 120 at 60 Hz, including
  frame preparation. `.bench-sim/factory.jsonl` gives mean, p95 and worst tick,
  misses above 16.67 ms, phase averages, memory and fingerprints. `slowestTicksMs`
  lists the slowest 5% of measured ticks with their individual phase times in milliseconds.
  Tick numbers start at 1 and include warmup, so the first measured tick is 61. `warmupFacetMs`
  totals conveyor table updates over the 60 warmup ticks, including the first.
  The Rust Wasm instance uses the same contact implementation as Play.
  Set `FACTORY_GENERAL=1` for a control that solves every carton through
  general rigid contacts with the same powered surface hooks. This also
  disables the short CCD exclusion for a supported carton crossing a seam.
  The JSON variant is `industrial-general` for that control and `industrial` for Play.
  `cpuPct` averages CPU use over the measured window. One logical core is 100%. Process
  usage includes worker threads. Simulation thread usage is omitted when Node lacks the counter.
  `gc` reports milliseconds of Node GC activity overlapping measured ticks, the number of
  affected ticks and how many missed the budget (`gcMisses` in the table). Each slow tick
  includes `gcOverlapMs`. Overlap alone cannot establish the cause of a miss.
  Beam and SDK timers are nested within behaviors and come from a second run with matching
  world and controller hashes. Memory includes the test process and reused WASM heap.
  Each tick publishes locally. There is no browser or worker transport in this run.

  Set `FACTORY_PARTS` to one size or a comma-separated list and `FACTORY_MODE` to `idle`, `production` or
  `congested` to narrow the run. Use `ramp` to vary only the first drive on each PLC scan
  while all other beds continue at a constant speed. `FACTORY_CARGO` overrides the box count with
  one to five boxes per lane. The explicit list `1000,2000,5000,10000` includes an additional
  1,000-component line with 200 boxes. For the 10,000-component, 1,000-box reference on PowerShell

  ```powershell
  $env:FACTORY_PARTS = '10000'
  $env:FACTORY_CARGO = '1000'
  $env:FACTORY_MODE = 'production'
  npm run bench-factory
  ```

  Both benchmarks use the engine's normal capacity settings. Selecting a size
  directly runs that size even without `FACTORY_EXPAND`.
  Clear the three environment variables to restore the default matrix.
  The [physics measurements](physics-migration.md#large-factory-comparison-with-the-archived-rapier-build)
  include the reference solver and both idle and active workloads.

- **`npm run bench-factory:browser`** uses the same layout filters. A full view of a large factory can exhaust GPU memory.
  Run `npm run build` first for optimized assets. Headless Chromium frames the
  entire line at 1440 by 900 and samples two seconds after at least 30 steps.
  `.bench-sim/factory-browser.jsonl` reports simulation steps/s, rendered frames/s,
  frame intervals, view CPU and available GPU timings, draws and triangles.
  Message delay includes serialization and waiting for the main thread from the
  worker's send until the page receives the frame. Compare runs on the same
  hardware and graphics backend. These samples measure a running editor.
- **`npm run bench-parts`** compares five execution paths in a
  locked-down test process. Each of 1, 100 or 1,000 cells has a conveyor, photoeye, cylinder
  and box. The scalar paths use the SDK for all three parts. Each scalar WASM cylinder has a
  private global. `batch-js` and `batch-wasm` keep conveyors and photoeyes on the JS SDK.
  The first scheduled cylinder advances all rods once per tick in contiguous typed arrays.
  This works because every rod runs every tick and reads the same controller snapshot.
  The batch bypasses the cylinder SDK callbacks but keeps normal attachment, scheduling,
  per-part command delivery and Rust contact physics.
  `batch-all` adds two experiments to `batch-js`. Scheduled conveyors with the same drive
  configuration, fixed orientation and control inputs share one drive calculation per tick.
  Scheduled photoeyes collect presence bits and publish their outputs together before the PLC
  scan. Beam casting stays with the simulation. The work counts include scheduled calls and
  groups so a group of one is visible.
  Separate verification runs hash tags, joint commands, conveyor speeds, beam readings
  and cargo poses every step for 120 steps at 60 Hz. A mismatch fails the run.
  Four interleaved runs per engine report median world setup time (including spawning cargo),
  retained V8 heap growth after GC (excluding native and external allocations), batch buffer
  capacity in bytes, and mean step time per run without frame publication. Compare the sample ranges before
  interpreting small median differences. The shared JavaScript fixtures are already compiled
  during packaging. WASM module construction is included in setup.
  To measure callback grouping on a saved scene, set `PARTS_PROJECT` to a project
  with reviewed JavaScript drive or photoeye callbacks. For OIP Script projects
  such as `examples/projects/jam-detect`, use `npm run bench-sim`.
  The benchmark recognizes reviewed script hashes and skips unsupported configurations.
  A project without any eligible calls fails the comparison. It runs the project as opened,
  with no operator input. The two-second warm-up and ten measured seconds include the PLC
  and a frame each step. Verification covers every frame's part outputs and cargo poses,
  final PLC values and completion count. Project timings include dispatch through the test
  adapters. These paths are experimental and never installed in the app.
- **`npm run record-project -- <project.oip | folder> <new.oiprec> [seconds] [--replay]`** runs a
  project from its initial state with no operator input. The result reports `backend` as
  `linked` for the Rust session shared with Play, or `worker` for JavaScript callbacks
  and layouts that require the script host. A guided line that leaves its supported
  region switches to general contact physics in Rust when possible. If the session
  needs the script host, that host records the unattended run from the start.
  The default is 10 simulated seconds and the maximum is 600. The recording samples
  the first and last steps and approximately 20 frames per simulated second.
  Both hosts send tag changes in order at their original step times, even when a pulse
  falls between samples. A burst is split into batches of at most 16,384 changes.
  Long names and text values can trigger smaller batches. The timeline retains up to
  64 MiB of frames and 500,000 changes. The recording header's `tags.exactFrom` marks
  the earliest time with a complete tag history. The command reports the retained
  frame interval and refuses to overwrite a file. Encoding stops if the header and
  frames together would exceed 128 MiB. Use a shorter duration to reduce file size.
  Add `--replay` for deterministic verification and PLC state queries. This embeds
  scene data, part scripts and program source in the file.
- **`node scripts/read-recording.mjs <run.oiprec> [cargo-id]`** prints a JSON summary
  and one line per sampled frame. Without a cargo ID it also lists tag changes and
  recorded PLC scan changes in time order. A cargo ID selects its trajectory and
  the sampled Watch values. Both recording readers limit files to 128 MiB and
  check the version, frame lengths, initial snapshot and delta sequence.
- **`npm run replay-recording -- <run.oiprec> [--at t1,t2] [--include plc,cargo,parts] [--variables a,b]`** - replays
  a recording saved with **Include replay data**, locked down like the worker, and checks it against the
  run's recorded checkpoints (`verified`; exit 1 when it does not match). Replay decodes all frame packets
  before running the saved program. Both readers preserve negative zero in JSON numbers and
  report integers outside the exact JavaScript number range as decimal strings.
  `--at` gives the exact state at those times
  instead, as the agent tool `inspect_recording` (`times`) does. Use `--variables 'Bank[65536]'` to read an individual
  array cell without listing the array. The [Rust review cursor](unified-engine.md#replay-and-validation)
  runs the saved controller and physics through the next checkpoint. Recordings with JavaScript callbacks
  use the script worker. The command warns when the file came from another build
  ([project-tests.md](project-tests.md) "A replayable recording").

## PLC engine

- **`npm run capabilities`** checks examples in ST, LD, SFC and FBD. Each accepted example must produce
  the expected values in the original program and after separate ST and PLCopen XML round trips.
  `-- --write` regenerates `public/st-capabilities.json` and the `/plc/` page. CI runs `-- --check`.
- **ST oracles** (all open source; see the vendor boundary in [AGENTS.md](../AGENTS.md)):
  - `npm run st-oracle` - MATIEC, IEC 2nd ed.
  - `npm run st-oracle:ed3` - STruC++, 3rd ed. `-- --execute` also builds each compiled case with g++, runs it and
    diffs it against the goldens; its known gaps are in `RUN_GAPS`.
  - `npm run st-oracle:xml` checks the corpus and all accepted examples on `/plc/` against the PLCopen TC6 2.01
    schema using .NET on Windows and `xmllint` elsewhere. Set `PLCOPEN_XSD` to use a local schema.
  - `npm run st-oracle:openplc` - OpenPLC's own editor reads each export, regenerates and builds it (pinned upstream,
    fetched, runs natively on Windows).
  - `npm run st-oracle:dry` - render only, no toolchain.
  - `npm run st-oracle:import` exercises both [importers](st-conformance.md#the-import-direction-has-its-own-oracle).
  - On Windows, `wsl -u root -- bash scripts/oracle-wsl.sh all` builds CI's pinned MATIEC and STruC++ in WSL
    and runs both against the working tree. Use `--execute` for MATIEC only or `ed3 --execute` for STruC++ only.
    Run the XML and import checks separately with npm.
- **Live link client**: `node scripts/live-link-client.mjs [--url <url>] [--source <file>] [--names <file.json> | name ...]`, with the token
  in `OIP_LIVE_TOKEN`, prints what the open desktop editor is running and its values as they change
  ([live-link.md](live-link.md)). Use a JSON array of up to 20,000 names for long lists. With no names it watches
  every listed variable. It is an example to copy, and imports nothing of the app.
- **PLC in the loop** (see [src/plc/DEVICE-IO.md](../src/plc/DEVICE-IO.md)):
  - `npm run openplc-loop` - a real OpenPLC Runtime v4 polls the headless sim over Modbus TCP and must stop a box
    where the in-process program does, bits and analog (a REAL each way). Uses `OPENPLC_URL`, else the per-user
    Windows install of the runtime's `Setup.exe`, started and stopped for the run.
  - `npm run openplc-loop:cells` runs two lines in one scene. The local PLC runs one, and OpenPLC runs the other as
    the named controller Cell2 (`Cell2::%IX100.0`), on the same addresses. The local PLC uses Play's scan clock.
    Cell2 uses the editor's link session and link 1 of the [Node socket host](../scripts/lib/desktop-plcio.mjs).
    Both lines must behave as the in-process run. Use the same runtime and environment as `openplc-loop`.
  - `npm run s7-loop` - the same case over S7 PUT/GET: the app's own S7 session against snap7's S7 server
    (python-snap7 2.x: `python -m pip install --target .s7-loop/snap7 python-snap7==2.0.2`), the program on the far
    side transcribed into Python over the server's memory. It tests the bytes, not a Siemens CPU. snap7 enforces no
    PUT/GET setting, rack/slot or protection level. `-- --db` puts the two REALs in a data block, DB10.DBD0 /
    DB10.DBD4.
  - `node e2e/guide-s7.mjs --check` checks the [S7 guide](../guides/s7/index.html) wiring, program listings and
    approval prompt against the Rust desktop source without opening a socket. Omit `--check` to follow
    the guide in the staged desktop app with a local test CPU. That run requires two manual
    [connection approvals](native-services.md). Verify each loopback address and port against the terminal.
  - No script here drives commercial vendor software (a vendor IDE, runtime or SCADA): the PLC links to those are the
    app's own protocol clients, proven against open-source peers.

### Specializing a function library

For type inference in the editor or `check-st`, declare a [generic function](st-conformance.md#generic-functions)
directly. Use this generator when you want a separate, concrete library for a chosen set of scalar types.

```sh
npm run --silent specialize-st -- examples/plc/in-band.st --types INT,DINT,ANY_REAL
```

Use a valid ST file with one simple scalar alias and one or more functions. In
[in-band.st](../examples/plc/in-band.st) the alias is `Reading`. The tool replaces each use of
`Reading` with a requested type and gives each function and its calls a matching suffix.
This example produces `InBand_INT`, `InBand_DINT`, `InBand_REAL` and `InBand_LREAL`. The
output on stdout is ordinary ST that you can paste into a program or save as a library.
The input file is unchanged.

`--types` takes scalar type names or [families](../src/plc/genericTypes.ts) with elementary members, such as `ANY_NUM` and `ANY_BIT`.
Overlapping requests produce one definition per type. Use distinct names for the alias, functions
and variables. Keep the alias free of an initializer or a string length. Both the input library and
the entire generated result must compile before any code is printed.

## Assets

- **`npm run bake-walls`** - bakes the building walls' light, self-shadows included, into lightmaps.
  [scripts/bake-wall-lighting.mjs](../scripts/bake-wall-lighting.mjs) is where the wall lights are defined, and its
  source models live in `assets/building-bake/`; re-run after changing either. `-- --check` is the CI gate.
