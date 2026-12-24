# Project copies and part updates

A project keeps a copy of each part it uses, including built-ins. For example,
updating the app leaves the project's conveyor unchanged until someone reviews
and accepts the new definition. The same rule applies to parts from the
[desktop shelf](parts-shelf.md).

## The rule

1. **A project holds its own copy of every part it uses**: built-ins, shelf parts, imported parts, cargo, and the
   parts those parts name (below). The project's parts (`store.userPackages`) are complete; the registry is those parts.
2. **Each copy records its sources.** `origin.app` and `origin.shelf`
   hold fingerprints of the versions copied from each source. A built-in copied through
   a team's shelf can have both an app and a shelf fingerprint. Older builds preserve
   unknown keys. Package format 6 introduced `origin`. `canonicalOrigin` maps the older
   `basedOn` and `fromShelf` fields when reading stored packages and folder manifests.
   The [fingerprint](../src/core/parts/partOrigin.ts) covers the manifest content
   and behavior source. It excludes fields derived from the script (`params`,
   `interactive`, `useParam`, `useLinks`, `unit` and `scriptLinks`). The SDK can
   change how it derives those fields without marking every project copy as edited.
   `matchesRecord` uses `storedPackageHash` for older stamps without the `v2:` prefix.
3. **The app is a source like the shelf.** The four statuses of [src/core/parts/partOrigin.ts](../src/core/parts/partOrigin.ts)
   (`sourceStatus`) apply to every part, whatever its source:

   | Project copy vs its origin | Source now vs its origin | Status |
   |---|---|---|
   | same | same | up to date |
   | same | changed | update available |
   | changed | same | edited here |
   | changed | changed | changed in both |

4. **Updates require confirmation.** Open **Update** on a part's card to review the
   changes for all placements. **Review** lists all available updates by source.
   **Update all** names any parts whose local edits it will discard. Updates change
   the library and have no undo step. When multiple sources have updates for the same
   part, the card prefers the shelf, then the app
   ([`partUpdates.ts`](../src/editor/parts/partUpdates.ts)).
   Dismissing the notice hides it until the next project opening. **Keep this project's
   version** suppresses the app's offer until the built-in changes again. Declined
   shelf updates keep their badges. One case is replaced without asking:
   [catalog parts saved as JavaScript](#catalog-parts-saved-as-javascript).
5. **Keep version history outside the app.** Commit `<project>/parts/<slug>/` to
   version control or back up the folder before replacing a definition.

`origin` is part of a part's manifest, so it travels with the part by every route (`.part.json`, Import Parts from
Folder, a project folder or `.oip`). A part carried by hand from a shelf or a built-in says "update available"
against the same source like any copy. A part that came from no source has nothing to compare with, so no stamp
would help it. Pinned by `src/editor/parts/partFile.test.ts` "a part keeps its origin on every import route". A known
gap: an imported part with a built-in's id and no `origin.app` goes in unstamped (status "same id, different
part"), while reading a format-4 project stamps its built-in copies with the current version.

## Catalog parts saved as JavaScript

JavaScript parts stop running on February 1, 2027, so a project's unedited copy of a catalog part that the app shipped as
JavaScript is replaced with today's OIP Script version as the project or scene file is read
([`shippedJsSwap.ts`](../src/core/parts/shippedJsSwap.ts)). A copy is unedited when its fingerprint is in
`shippedJsParts.generated.ts`, which `npm run parts:record` writes from `test-corpus/`. None of its code runs to decide this,
and a folder's `manifest.json` and `behavior.js` are enough. Part files, folder imports and the parts shelf do the same.
An edited copy stays JavaScript, and the person converts it.

Placed parts keep their position, name, settings and tags, with these adjustments:

- A part whose comms switch was off used none of its tags. Today's parts have no switch, so those tags are cleared and
  the load reports it.
- A setting the file does not give takes the default the old version had, where today's differs.
- Platforms and stairs had one color for the steel and the rails. Both of today's colors start at it.

A project folder keeps its old files until something is saved. That save writes each replaced part whole, in the same
round as the scene. Live rooms read one part at a time without the placed copies, so a part in an existing room is not
replaced.

## What an update changes

The stamp says that a part has a newer version. Review also says what taking it changes. `partChanges(from, to)`
([src/core/parts/partChanges.ts](../src/core/parts/partChanges.ts)) compares the project's copy with the source's version and
lists the differences most severe first: **breaking** (a signal removed or its direction or type changed, a setting
removed or retyped), **placement** (snap features, shape or colliders, conveyor joins: placed copies may sit
differently), **behavior** (the script, defaults, ranges, new signals or settings), **appearance** (models, textures,
materials) and **wording** (labels and descriptions, counted rather than listed). It reads the params the SDK derives
from the script, which the fingerprint leaves out, because a removed signal is how a script change shows to the person
deciding; the fingerprint alone decides whether there is an update. One headless function, so Review, a CLI and the
agent door report the same thing.

**Whether a break matters here** depends on the project, not the part. A removed signal that nothing wires is
harmless, and one the program reads is the real break. So Review also says, under each breaking signal change, what it
breaks in this project: the tag each placed copy is wired to, the program's rungs and lines that use it
(`plc/crossRef.ts`), and the other devices wired to the same tag (`plc/bindings.ts`), or that no placed copy is
wired to it at all. That is [src/plc/updateImpact.ts](../src/plc/updateImpact.ts), loaded when Review opens rather
than with the notice, since it reads the program's ladder.

Comparing packages cannot say why a script changed or what the change does: "The part's script changed" is the
most common line and the least informative, and timing or sensing changes live there. Nor does Review say whether
the line still works with the new version. Run the project's tests (`test-project`) after taking an update for that.

## Variants: two versions side by side

Editing a part in place keeps its id and its origin (status "edited here"). A project that wants the original AND its
variant, e.g. a heavy-duty conveyor beside the standard one, uses **Save as New Part** (the
`part.saveAsNew` command, in the Inspector header and the command palette; `controller.saveAsNewPart`,
`asNewPartFrom` in core/builtInVersion.ts). It copies the part under its own `user.<stem>` id and a "(variant)" name
into the library; placed parts keep the part they are. Made from a built-in, directly or through the project's copy,
it records the built-in's id and the version it came from (`origin.appPart`, `origin.app`), and the Inspector says
"Made from the app's Belt Conveyor", adding "which the app has updated since" when the base changes
(`variantBase`). A variant is never an "update" of its base, so there is nothing to take, only to know. One id is one
definition in a project, always: the registry, the sim worker, rooms, the PLC signal catalog and the sandbox all key
by id.

## Parts that name other parts

Copying a part copies the parts it names, at their current versions, stamped the same way. Otherwise a copied part
could point at a part the project does not have (`packageDependencies`). The cases are:

- `pallet-dispenser`'s `holds.part` names `oip.pallet` (examples/parts/pallet-dispenser/rig.json).
- `unit-load` declares its pieces (`unit.pieces`: `oip.pallet` and `oip.box`, examples/parts/unit-load/behavior.oips),
  and [src/core/frame.ts](../src/core/frame.ts) `unitPieces` reads them through `unitPiecesOf`. A stored copy
  without the declaration falls back to the same pair (`UNDECLARED_UNIT_PIECES` in core/parts/partPackage.ts).
- A product param (`product: true`, a string naming a cargo part) names what a spawner makes or a sink counts. Its
  default is a dependency of the part (`packageDependencies`), and a value an instance sets is one of the project
  (`productRefsOf`, followed by `missingLibraryCopies`, the CLIs' `projectLibrary` and the editor's `forSim`, which
  hands the sim worker every product the scene's parts name). The Spawner (`oip.box-spawner`) defaults to `oip.box`
  and the Pallet Spawner to `oip.pallet`.
- The controller promotes a selected spawned body to the cargo part it was spawned as, with the params it was made
  with and its live colour (`promoteCargoBoxes`, `promotedAs` in editor/controller/liveCargo.ts). A kind-only
  `ctx.spawn({ kind })` names its part through `kindSpawnRef` (core/frame.ts): `oip.tote` or `oip.pallet` at a
  standard size, else `oip.box`. That makes run state (dropped at Stop), not a document part, and the registry lookup
  resolves the project's copy. A body made as no product stays transient, and so does a body whose part the project
  does not hold (a tote in a project that has no Tote).

Updating a part offers to update the parts it names. Parts name each other by id, with no version ranges.

## Keeping old copies running

[`upgradeStoredPackage`](../src/core/parts/partUpgrade.ts) migrates supported
older packages. The upgrade table defines the oldest version the app accepts.
`RETIRED_SHAPE_KINDS` tracks the grace period for retired rig shapes
(`npm run retired-kinds`). The [part corpus](#gates) checks that recorded versions
still load and produce the expected behavior.

### The Part SDK level

The [SDK level](../src/core/parts/partSdk.ts) identifies the capabilities available
when the part was built. A new callback or optional manifest field can raise the
level without requiring a change to the stored package format.

- `PART_SDK_LEVEL` is one integer, raised whenever the SDK's surface changes. `npm run build-part-sdk` records a hash
  of each level's surface in `packages/part-sdk/levels.json` (declarations without comments, the schema without
  descriptions) and fails when the surface no longer matches the recorded level. The published package's version is
  `0.<level>.0`.
- `validatePart` stamps every part it builds with `sdk: { level, of }`: the level of the build that last changed the
  part and the part's fingerprint at that time. A stamp is kept while the fingerprint matches, so loading or copying
  a part keeps the level it was made under. A part changed since its stamp takes the current build's level the next
  time it is built. Until then its level is unknown and nothing is said.
- The stamp is left out of the fingerprint and the stored hash (`NOT_THE_PART` in core/parts/partOrigin.ts), so it never
  reads as an update, an edit or a new corpus version.
- The Problems dock warns when a placed part's SDK level exceeds the app's.
  The stamp alone cannot establish whether that part uses a newer feature.
  Reload a stale tab or update the app before troubleshooting compatibility.

## Format 5

On read, a format-4 project gets a copy of every built-in its scene places (and what
those name), stamped with the current app's fingerprint (`keepDefinitionsOnce`, `missingLibraryCopies` in
core/project/project.ts). That is the best available choice, since nothing records which version it was actually built
against. A copy that already has a record (`origin.app` from an edit, `origin.shelf` from the shelf) keeps it. A
built-in copy a scene carries with no `origin.app` (a format-2 snapshot) gives way to the current built-in. One
with a record (a scene file from another project) joins the library as that project's version. Library entries are never
dropped, used or not: an unused untouched copy could be pruned, but that would delete the folder "Open in external
editor" has just made for a part not yet placed.

Where it is enforced:

- **Reading and writing a document**: every route through `keepDefinitionsOnce` (`validateProject`,
  `serializeProject`, `sceneToProject`, the editor's `assembleProject`) completes the library.
- **The editor**: every autosave completes `store.userPackages` first (`completeLibrary`), so a placed part, a pasted
  one and the demo fork all become the project's own at the next write. Not an undo step.
  Registering an untouched copy rebuilds nothing: `packagesEqual` ignores `origin`.
- **Checking a part's params**: `validateScene(data, runsAsEmbedded)` checks them against the project's copy, never
  against the app's newer version of the same id.
- **A copy identical to the app's built-in is the built-in for display**: its committed thumbnail, its bare name, no ✕
  (`sameAsBuiltIn`, core/builtInVersion.ts). ✕ on a project's own version of a built-in, and "Use the app's new
  version", replace it with a fresh copy of the app's version while anything places it (`store.removeUserPackage`).
- **The CLIs**: `add-part` copies a built-in into `parts/<id>/`, stamped, with the parts it names; the readers complete
  an older folder through `validateProject` (`scripts/lib/builtIns.mjs` must still be declared first).
- **Rooms**: a room seeded from a project marks every library entry as edited, so the creator's copies
  are what the room runs.

A reader that supports only project format 4 rejects format 5. Format 5
stores asset URLs such as `/models/X.glb`. See [shipped asset bytes](#shipped-asset-bytes)
for how older projects resolve these URLs.

## Assets

Project format 6 introduced separate files for models and textures. A project
folder, `.oip` archive, shelf entry and single-part `.oippart` archive use the same
layout. The manifest names each file by the hash of its contents
([`partAssets.ts`](../src/core/parts/partAssets.ts)).

```
parts/<slug>/manifest.json
parts/<slug>/behavior.oips           (or behavior.js for JavaScript)
parts/<slug>/assets/<sha256>.glb     (or .webp, ...)
parts/<slug>/locales/<tag>.json      (one per language)
```

The [installer](native-services.md#installers) registers `.oip`
and `.oippart`. The macOS app bundle declares both types. Opening a project archive imports a new project and leaves the
archive unchanged. The reader also accepts legacy `.part.json` and flat `.oip` files.

The reader restores file contents to base64 `data` in memory. A shipped asset can
instead use a `url` and `sha256`. When a hash is present, `partFingerprint` uses
that hash, keeping the part's identity consistent across storage forms. Replacing
a model changes the fingerprint just as editing the script does.

### Shipped asset bytes

`scripts/bake-part-assets.mjs` runs the build's own optimizer (scripts/optimize-assets.mjs) over each model and
texture a first-party part names. It commits the result as `public/part-assets/<sha256>.<ext>`, append-only and
byte-identical to `dist/`, with the table `src/core/shippedPartAssets.ts`. The table is generated:
source URL -> hash, plus the input version it was baked from, so `shippedAssets.test.ts` fails on a stale bake.

The package build points such an asset at its baked file with its `sha256` (`pinShippedAsset`,
core/shippedAssets.ts), so dev draws the same bytes production does. A re-exported model is a new hash: "update
available", never a silent change to old projects. An asset that carries its hash fingerprints by the hash alone
(`partFingerprint`), so the same part reads the same as bytes, as a folder file or as a reference.

The writers (folder, `.oip`, shelf) ask `editor/parts/shippedAssetCache.ts` for the bytes synchronously and write
`assets/<sha256>.*`. The cache fetches and hash-checks them when a part enters the library. An asset whose bytes
have not arrived yet is written as its reference until the next round. Read back, bytes the app ships are held as
a reference again (`referenceShippedAssets`), which keeps the autosave light.

The cargo assets the renderer loads by path (the box's and the pallet's textures) are not part assets.

**A source model is removed from `public/` once no current part names it, but its baked bytes are kept for good.**
An older copy may name an asset by source path (`/models/Diverter.glb`) rather than by baked file. The app
fetches that path from the baked file it last shipped for it (`shippedFetchUrl`, src/core/shippedAssets.ts), whose
entry in the baked table and file in `public/part-assets/` are kept for good. The copy itself is never rewritten:
its fingerprint reads the path, so a rewrite would report the part as edited. So when a part is redrawn in code,
its model and textures are deleted in the same change. `scripts/check-orphan-models.mjs` fails the build until the
model is deleted. It checks GLBs only, so textures must be deleted by hand. `e2e/verify-retired-model-sources.mjs`
proves the old copies still draw (the Diverter's model and the six-axis robot's suction tool are two such sources).

## Rooms

A room carries copies of the parts in it, built-ins included, so definitions agree across peers. Each package
travels in the Y.Doc as three fields (`src/collab/schema.ts` `packageFields`): `def` (the manifest as JSON),
`behavior` (the source) and `blob` (its assets, materials and thumbnail as JSON, `''` when it has none).
`writePackage` writes each field only when it differs, and a changed `blob` is re-sent whole.
Embedded asset bytes in that blob would be re-sent with every change, and a reference with no hash would resolve
against each peer's own app, so two app versions could draw different models in one room.

**Embedded asset bytes do not enter the Y.Doc.** An editor writes an embedded asset into the package's `blob` as
`{ ..., room: <sha256> }` in place of `data` and uploads the bytes to the collab server's asset store. A peer
fetches each hash once and caches it, and reads the asset back exactly as written, so a package is equal on every
peer. Both directions stay synchronous for the schema. The upload is queued and retried, and a package whose bytes
have not arrived is left out of the read until they do (the bridge handles a part whose package comes later). A
first-party asset is a `url` with a `sha256` ([Shipped asset bytes](#shipped-asset-bytes)), which every app version
serving that hash has, so it travels as it is.

- Uploads wait in memory. If you close a tab before an upload finishes, the room may
  reference a missing model. The page warns about pending uploads. The original browser
  can resend a missing model from its project. If the server rejects an oversized model,
  the editor displays a notice.
- Client: `src/collab/roomAssets.ts`, hooked into `schema.ts` `packageFields` / `packageFromMap`; configured in
  `main.tsx` when a room boots (viewers fetch, only editors upload).
- Server: `server/assets.mjs` on the collab VM's own disk (`/var/lib/oip-collab/assets`):
  `GET /assets/<sha256>` public and immutable, `PUT` only with a room's edit secret, capped per file and per IP per
  hour, CORS + CORP because `/app/` is cross-origin isolated, swept daily once no stored room or snapshot names an
  asset. `backup.sh` mirrors the folder (add-only). See `server/DEPLOY.md`.
- Deploy order does not matter. An editor writes hashes only after a probe finds the store (its answers carry an
  exposed `X-Oip-Asset-Store: 1`). Against a server without it, the editor keeps embedding.
- Mixed builds: a client without the asset store cannot read a hashed asset, but it goes view-only in a room a newer
  build has claimed (`claimRoomBuild`), until it reloads.
- Gate: `e2e/verify-collab-room-assets.mjs` (in the curated list).

Taking an update or choosing **Keep this project's version** changes the room's
shared library. Everyone in the room sees the decision in the change feed.
**Update all** warns that the change applies to everyone.
See `sharePackageChange`.

A part must fingerprint the same on every peer, or an untouched copy reads as edited. So a package's empty
`materials` or `assets` list is sent like a filled one. A room written before that holds such a part without the
list, and reading it puts the list back when the part's own records match only with it
(`withRecordedEmptyMaterials`, core/parts/partOrigin.ts).

## Gates

- `verify-project-format3` covers format 5 migration.
- **The part corpus** stores each version under `test-corpus/parts/<id>/<storedPackageHash>.json`.
  After a first-party change, `npm run parts:record` adds new versions and their
  digests to `test-corpus/behaviour.json`. Existing entries remain unchanged.
  [`partCorpus.test.ts`](../src/sim/partCorpus.test.ts) checks that every current
  first-party version is present. It loads each recorded version and runs it for
  two seconds in isolation. The digest covers cargo positions to the millimetre,
  joints, lamps, displays and values.
  When the contact model changes a resting height or a dispenser placement,
  [contact-positions.json](../test-corpus/contact-positions.json) binds each affected original digest to
  its archived facts and exact replacement positions. The test first verifies those facts against the
  original digest, then compares the entire live digest with the same facts and new positions.
  See [physics compatibility](physics-migration.md#compatibility).
- `verify-oip-complete`: a placed Gantry draws from `/part-assets/` and never the raw `/models/` file, and an
  exported `.oip` holds its model as `assets/<sha256>.glb`, byte-identical to the shipped bytes, with no URL, and
  reads back as the same part.
- `verify-collab-room-assets`: a room's Y.Doc holds no asset bytes.

## App code names capabilities, not parts

A built-in is a part the app happens to ship. When app code names a part by id, no part a user makes can do what
that one does. So the engine offers capabilities that a part declares (a cargo body, a snap connector, a
hidden-from-catalog flag), and app code names a part only where it is content: a demo scene, the tutorial, the list of
parts the app ships. `src/core/parts/partIdCoupling.test.ts` holds that line. It lists the content files and the
remaining couplings, each with what removes it, and fails on a new one or on a listed file that names no part, so the
list can only shrink.

A part can leave the app only where every project that places it carries its own copy. A project saved in format 5 or
later always does, and so does a room. A format 4 or older project holds no copy of a built-in it places, so it refuses
to load once the app no longer ships one of them: "parts[n].packageId ... is neither in the project's part library nor
a built-in part of this app".
