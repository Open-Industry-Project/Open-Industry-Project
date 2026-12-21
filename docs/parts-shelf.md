# The parts shelf

The desktop parts shelf lets a team reuse parts across projects. Place a shelf part
to copy it into the project's library. The project keeps its own definition and can
open on another machine without access to the shelf. Updates require confirmation.

## Set up the shelf

1. In **Settings > Parts > Parts shelf**, choose **Change folder…**. Use a shared
   drive or a Git checkout to share parts with a team. The default is
   `Documents/Open Industry Project/Parts`.
2. Use one subfolder per part. Include `manifest.json` and exactly one behavior file,
   `behavior.oips` for [OIP Script](part-authoring-guide.md#oip-script) or `behavior.js`
   for JavaScript. The loader checks the source marker after whitespace and `//`
   comments. A mismatched extension appears as a folder problem.
3. Open the Catalog to place a part. If a folder cannot be read, check the notice
   above the cards. **Show folder** opens the shelf in the file manager.

The [desktop host](../apps/native/src/project_files.rs) saves the selected folder
in `Native/shelf.json` under the app data directory. `OIP_SHELF_DIR` overrides it
at startup. Benchmark profiles use their own `shelf` directory.

## Catalog actions

- **Shelf** marks a part available from the shelf. The Catalog shows one card per
  part ID in its category. Search by name. **Update** opens the same review dialog
  as an app or library update ([part sources](part-sources.md)).
- **A team's version of a built-in** never takes the built-in's card over. The card places the app's version and
  carries "Shelf version"; clicking it lists what changes from the app's version, then takes the shelf's. Otherwise
  one person's Put on shelf would change what a built-in's card places in every project.
- **Placing** copies the part into the project's library when you start placement.
  Cancelling placement leaves the copy in the library. As with Import part, undo
  affects the placement only.
- **Put on shelf** copies the project's version onto the shelf: the card's right-click menu, the Part Editor's
  actions, or the command palette (`part.putOnShelf`). It is offered for a part the project made or changed. A stock
  built-in is in every project already.
- **Card images.** A part that is only on the shelf is not loaded in the project, so the app cannot render its card.
  Put on shelf writes the card image beside the part as `thumbnail.png`, the way a part library ships one. The image
  is not part of the part's content, so it never changes which version a copy reads as. A part changed on disk by
  hand keeps the image of the version last put there until it is put on the shelf again.
- The shelf is read after the scene first paints, again when the window regains focus (a teammate or a git pull
  can change it under the app), and after every shelf action. A focus first asks the shell for the files' names, sizes
  and change times (`shelfSignature`) and reads the shelf whole only when those moved: a team's version of a built-in
  carries its model, several MB. The editor compiles OIP Script in Rust and evaluates JavaScript in the
  [part sandbox](part-sandbox.md). It reuses the built part when the manifest and behavior source match
  the previous read.

## Knowing a copy is out of date

The project stores the fingerprint of the version it copied in `origin.shelf`.
It covers the manifest, behavior and assets in canonical order, excluding fields
derived by the SDK. [`partShelf.ts`](../src/core/parts/partShelf.ts) compares
that fingerprint with the project copy and the current shelf version.

| Project copy vs original | Shelf vs original | State | Shown |
|---|---|---|---|
| same | same | up to date | a quiet "Shelf" |
| same | changed | the shelf has a newer version | "Update" |
| changed | same | edited in this project | "Put on shelf" |
| changed | changed | both changed | "Update" in a warning colour; updating asks first, showing that this project's edits will be replaced |

**Update** shows the differences and identifies affected signals before replacing
the definition for every placement. **Update all** includes shelf updates and
lists any local changes it would discard. Declining an update keeps the current
copy and the badge. These library changes have no undo step.

**Put on shelf** asks before replacing a different version. It shows what will
change for projects that later take the update. The comparison uses content
because file dates can change during a Git checkout or network copy.

## Identity

A part is matched by its id (`acme.transfer`). Two different parts that share an id (the project's did not come from
the shelf, and its content differs) are a conflict neither side resolves silently: the card places the project's part,
and the project's part cannot be put over the shelf's. Two versions of one built-in are the exception: they are the
same part with different edits, and a built-in's copy cannot be renamed apart. A shelf version of a built-in reads as
"Update" to the project's untouched copy, which has no edits to lose, and as "changed in both" to an edited one.
Otherwise the card offers "Rename ours…", which gives the project's part a new id
(`store.renameUserPackage`, core/parts/partRename.ts). Every placed copy moves with it, and the undo history is rewritten
to the new id, so no earlier step brings the old one back. Like Import part it is a library change, not an undo step.
The shelf's part is never the one renamed: other projects may use it under its id. The rename is refused in a room,
while running, for a copy of a built-in (Save as a New Part makes a variant), and while another part's definition
names the part (held cargo, a unit load's pieces), since that part's script would have to change.

## Scope

Each shelf entry holds one part version. Copy any other parts it references
separately. For public distribution, use [part libraries](part-libraries.md).

[`shelfListing.ts`](../src/editor/parts/shelfListing.ts) supplies the editor's
listing. [`shelfActions.ts`](../src/editor/parts/shelfActions.ts) handles updates
and renames. The [desktop file service](../apps/native/src/project_files/parts.rs)
reads and writes the folders.
