# Part libraries

A part library distributes versioned parts independently of the app. Installing a part
copies it into the project. The project publishes and signs its own libraries.
Anyone can host another one, and a project reads it by its address.

## The pieces

### In the app

- **Index format and statuses:** [src/core/parts/partLibrary.ts](../src/core/parts/partLibrary.ts). `validateLibraryIndex`
  treats an index as untrusted: every file it names must be a `.oippart` path inside the library. `offeredVersion`
  is the newest version this build's SDK level runs ([part-sources.md](part-sources.md), "The Part SDK level").
  `libraryStatus` gives the four statuses from the listed fingerprint, so a listing needs no download.
  `checkLibraryDownload` requires a file to hash to its listed SHA-256 and build into its listed fingerprint.
- **Fetching and installing:** [src/editor/parts/partLibraries.ts](../src/editor/parts/partLibraries.ts).
- [`partLibraryUrls.ts`](../src/editor/parts/partLibraryUrls.ts) lists the official
  libraries. **Settings > Parts > Part libraries** lets you disable one and
  add or remove your own libraries. The app checks each new address and reports
  invalid indexes and CORS failures. To read only selected indexes for one
  session, supply `?library=<index-url>`. Repeat the parameter for more indexes.
- **Updates in the Parts dock:** [libraryUpdates.ts](../src/editor/parts/libraryUpdates.ts). A project that holds a part
  from a library (recorded `origin.library`, or a copy of a built-in the app no longer ships) reads its libraries
  once, after the scene's first paint, and downloads and checks each newer version. That part's card then carries the
  same "Update" badge an app or shelf update does, and the updates notice counts it ([part-sources.md](part-sources.md)).
  A project with no library part makes no request, and a library that cannot be reached says nothing. Get parts hands
  the listings it reads to the same place, so the cards follow what that window shows.
- Open [**Get parts**](../src/editor/components/GetPartsWindow.tsx) from the Parts
  dock or **File > Get Parts…**. The editor downloads and checks listed parts. Each
  card shows the publisher's description and capabilities derived from the part,
  such as fork pickup or stacking. Select a publisher to filter the list.
  **Add to project** copies a definition into the library without placing it.
  **Update** opens the change dialog. **Update all** asks for confirmation first.
  Use **Add a library** to supply another index URL.
- **Credit:** a copy added from a library keeps who made it (`PartPackage.credit`, core/parts/partPackage.ts
  `PartCredit`): the listed publisher and their GitHub page, the Open Industry Project for its own libraries, or only
  the library's name. The app writes it from the listing. It is kept through edits and Save as New Part and travels
  in exported projects, rooms and part files, since CC BY 4.0 requires attribution. It is not part of what the part
  is (`NOT_THE_PART`), so it never makes a copy read as edited. The Inspector shows it under the part's name, and the
  Parts dock card in its tooltip ([partCredit.ts](../src/editor/parts/partCredit.ts)). A link is followed only to a GitHub
  page or the project's site. Credit is Part SDK level 4.
- **Agent tools:** [libraryTools.ts](../src/editor/agent/libraryTools.ts), `get_catalog` (`external: "library"`) and
  `manage_part_library` (`action: "install_library"`, [agent-tools.md](agent-tools.md)). A listing's names and descriptions reach the agent under
  `publisherText`.
- **Moved built-ins:** in a first-party library, a copy recorded as the app's built-in (`origin.app`) reads as made
  from the library, and so does a built-in the document places but has not copied yet. First-party means an `oip.*`
  id that carries the project's signature, from any host, or one served over https from `parts.openindustryproject.org`
  (`FIRST_PARTY_LIBRARY_HOSTS`, for an unsigned index on that host; a dev build adds 127.0.0.1 for the gate). The id
  alone is not enough, because anyone can host an index named `oip.*`, and its parts would then read as updates to the
  built-ins.
- **Signing:** [src/core/librarySignature.ts](../src/core/librarySignature.ts). The project's Ed25519 key signs each
  index it publishes, over the index without its `signature` field in canonical JSON. The index names each part file
  by its SHA-256, so the signature covers every byte a part brings. The public keys are in
  [librarySigningKeys.ts](../src/core/librarySigningKeys.ts), written by `npm run library-key`, which puts the private
  key in CI secrets and nowhere else. `readLibrary` refuses an index that a trusted key signed and that has changed
  since, rather than reading it as unsigned. An index signed by a key the build does not have reads as unsigned, so an
  installed app that lacks a newer key still reads the project's libraries. oip-web's CI fails on such an index
  instead, so no deploy ships without the key. Get parts says when a library is signed. A dev build also trusts the
  gates' key (`e2e/_library-test-key.mjs`), whose private half is public.

### In the repository and the release pipeline

- **Library sources:** `libraries/<name>/<part>/` holds a first-party library that is not a built-in: the part folder
  (`manifest.json` and either `behavior.oips` or `behavior.js`), its `thumbnail.webp` (`npm run thumbnails -- --libraries`) and a
  `description.txt` shown in Get parts. The old-parts corpus records these parts as it records `examples/parts`.
- **Packing:** `npm run build-library` packs a library, append-only (docs/cli.md): `--from libraries/<name>` for a
  library's sources, `--category` or `--part` for built-ins. It refuses a
  new first-party version that is not in the old-parts corpus (`test-corpus/parts/`), so every later build runs every
  published version. A library built from a source folder lists what the folder holds: a part whose source is removed
  leaves the index (delisted), while its published files stay and projects that added it keep their copies. The
  packed bytes are the same on every machine: the archive's fixed entry time is built from local fields, because a
  zip stores local time.
- **Signing step:** `npm run sign-library` signs, in a step of its own that runs no part code.
- **Publishing:** [library.yml](../.github/workflows/library.yml), started by hand, reads the published index and packs
  a library's source folder (`from`) or a category of built-ins. It signs the index
  when the `PART_LIBRARY_SIGNING_KEY` secret is set and uploads only the new files to the `oip-parts` bucket, the
  index last. Packing and uploading are separate jobs, so the job that runs parts holds no secret. Part files are
  cached for a year and the index for a minute. The bucket allows GET from any origin
  ([library-bucket-cors.json](../.github/library-bucket-cors.json)), so the site, a self-hosted copy and the desktop
  shell can all read it. The app's fetches need only CORS, so no CORP header is set.
- **Gates:** `e2e/verify-part-library.mjs` packs Containers and Structure and serves them from a second origin with
  the bucket's headers. It adds a part through Get parts, publishes and takes an update with Update and Update all,
  checks the demo's built-ins, and checks that the same index from another host claims none of them unless it is
  signed. It refuses a signed index changed afterwards, shows a listed part's publisher, checks that a library
  without CORS is reported, and adds a library in Settings. `e2e/verify-sim-hang.mjs` runs a part that never returns.

### Libraries

- `oip.structure`: `https://parts.openindustryproject.org/oip.structure/index.json`.
- `oip.containers`: `https://parts.openindustryproject.org/oip.containers/index.json`, listed for everyone
  (`libraries/containers`: the Drum, the IBC tote and the Tote, [cargo-bodies.md](cargo-bodies.md)). The app does not
  ship its parts. The three sources declare their parameters in OIP Script and use `passive;`.
  Projects keep the version they installed until the user chooses an update.
  After `npm run native:headless:build`, run `node scripts/native-catalog.mjs --containers`
  to compare default and customized project archives on native Rust and Wasm with the editor's
  contact simulation. The check also compares shape identifiers, sizes and poses in the Wasm frame.

## Why libraries

Authors can release fixes without waiting for an app update. Users choose which
parts to install. For sharing parts within a team, the [parts shelf](parts-shelf.md)
also works with a shared folder or Git repository.

## The rules it keeps

Everything in [part-sources.md](part-sources.md) holds. A library is one more source a project copies from:

- **A project's own copies are the only place its parts come from.** Installing a part from a library copies it in,
  assets included, and stamps `origin.library` with the fingerprint it was copied from. Nothing reads a library live.
- **Updates are explicit.** The four statuses and the update dialog are the shelf's and the built-ins'.
- **One layout everywhere a part is stored.** A library version is the same part folder a project's `parts/` holds.
- **No account to use the app.** Building, simulating, installing parts and self-hosting never ask anyone to sign in.

## What a library is

- **A static index.** One JSON file per library listing its parts, each with its versions. A version names its part file
  by a URL that never changes, its content hash, its Part SDK level and its thumbnail. The index names one licence, a
  code licence and an assets licence, that every listed part is published under (`licence` in `PartLibraryIndex`,
  src/core/parts/partLibrary.ts), and an append may not change it. The project signs its own indexes. A static file host can serve the entire library.
- **Released on its own schedule.** Publishing a library version adds files and index entries and never rewrites an
  existing one, like `public/part-assets/`. An app deploy and a library release do not wait for each other.
- **Read by version.** The app filters the index by its own `PART_SDK_LEVEL`. A version newer than the app shows
  "needs a newer version of the app" (or "reload" in a tab left open across a deploy) instead of installing.
- **First-party parts can live in libraries.** Projects hold their own copies, so moving a built-in into a library
  changes no project.

## Where it lives

- **Code: oip-web.** The index format and the library source (`src/core`), the Get parts window, the sources of the
  first-party libraries (`libraries/`), and the command-line tools the release pipeline runs. A part is checked by the
  same code the app runs.
- **Published files: an R2 bucket on its own subdomain** (`parts.openindustryproject.org`), set up like
  `downloads.openindustryproject.org`. Files are copies, never links to an author's repository, because a listed
  version is a permanent test (below) and must not disappear. `/app/` is cross-origin isolated, so the bucket must
  answer with CORS headers or the app's fetches are blocked. An image the app shows straight from the bucket (a
  listed thumbnail) must then be requested with CORS too (`crossorigin`), or the bucket would also need
  `Cross-Origin-Resource-Policy`. Not on the Pages site: that
  would tie each library release to an app deploy. Files never change, so they are served with long cache lifetimes.
- **Self-hosting.** The index URL is a setting. A self-hosted copy mirrors the bucket's files or points at an index of
  its own.

## How a deploy keeps working with published parts

Every published first-party version is in the [part corpus](part-sources.md#gates), which each build runs, and
`build-library` refuses a new version that is not. CI also runs
[`check-libraries.mjs`](../scripts/check-libraries.mjs), which reads the official indexes and fails when this build
lacks the key one is signed with. A part from anywhere else loads through `upgradeStoredPackage`, and the Part SDK
level warns when it is newer than the app, but no deploy is bound to it.

## Signing and publishers

- The project signs the index, including the hashes of the published files. The private key belongs in CI secrets.
- An index may name who made a part: `publisher`, a GitHub account or organization, and `publishedAs`, a name and site
  shown in its place. The site is linked only from an index the project signed, since any library can be added by
  address.

## Trust

The host compiles OIP Script in Rust and runs JavaScript parts in the
[part sandbox](part-sandbox.md). A JavaScript `geometry()` call can still hang the page.

During a run, the [watchdog](part-sandbox.md#hangs-in-the-simulation) checks for
worker progress. It allows 30 seconds before the first frame and 10 seconds
afterward. If the worker stops responding, the editor ends the run. Press
**Play** to start a fresh worker.

## Agents

Agents can [search the index and install parts](agent-tools.md). Treat publisher
text, including names, descriptions and script comments, as untrusted data.
The tools group listing text under `publisherText`.

## Licences and takedowns

The project's libraries use MIT for behavior code and CC BY 4.0 for models and textures. Send takedown requests to
[parts@openindustryproject.org](mailto:parts@openindustryproject.org). The project removes credibly reported infringing
parts from the index and deletes their files within seven days. Projects that already copied the part keep their
copies. The [privacy policy](../privacy/index.html) covers what getting a part sends.

## App code names capabilities, not parts

A built-in is a part the app happens to ship. When app code names a part by id, that part can never move to a
library, and a part from a library can never do what it does. So the engine offers capabilities that a part declares
(a cargo body, a snap connector, a hidden-from-catalog flag), and app code names a part only where it is content: a
demo scene, the tutorial, the list of parts the app ships. `src/core/parts/partIdCoupling.test.ts` holds that line. It
lists the content files and the remaining couplings, each with what removes it, and fails on a new one or on a listed
file that names no part, so the list can only shrink.

Which parts stay in the app and which can be library-only follows from it:

- **In the app:** parts the engine still names, parts the demo, tutorial or a worked example uses, and core equipment.
- **Library-only:** standalone parts nothing in the app names that serve a narrower set of users. A new part of that
  kind is published to a library from the start rather than shipped in the app.

A worked example that uses a part moved out of the app holds its own copy of it.

A part can leave the app only where every project that places it carries its own copy. A project saved in format 5 or
later always does (every part it uses is its own copy in the project's parts), and so does a room. A format 4 or older
project holds no copy of a built-in it places, so it refuses to load once the app no longer ships one of them:
"parts[n].packageId ... is neither in the project's part library nor a built-in part of this app". So a built-in may
move to a library only when every app build that shipped it wrote format 5 or later. A built-in that shipped before
format 5 needs a fallback first, such as copying the missing part in from its first-party library when the project
opens.
