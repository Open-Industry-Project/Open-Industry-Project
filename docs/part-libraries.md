# Part libraries

A part library distributes versioned parts independently of the app. Installing a part
copies it into the project. To publish in the Community library, [submit a pull
request](#publishing) through the editor. The project hosts accepted versions and
signs the index.

## The pieces

### In the app

- **Index format and statuses:** [src/core/parts/partLibrary.ts](../src/core/parts/partLibrary.ts). `validateLibraryIndex`
  treats an index as untrusted: every file it names must be a `.oippart` path inside the library. `offeredVersion`
  is the newest version this build's SDK level runs ([part-sources.md](part-sources.md), "The Part SDK level").
  `libraryStatus` gives the four statuses from the listed fingerprint, so a listing needs no download.
  `checkLibraryDownload` requires a file to hash to its listed SHA-256 and build into its listed fingerprint.
- **Fetching and installing:** [src/editor/parts/partLibraries.ts](../src/editor/parts/partLibraries.ts).
- [`partLibraryUrls.ts`](../src/editor/parts/partLibraryUrls.ts) lists Containers and
  Community. **Settings > Parts > Part libraries** lets you disable either one and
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
  Use **Add a library** to supply another index URL, or **Publish a part** under
  **Your parts** to submit a project part.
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
  library's sources, `--category` or `--part` for built-ins, `--listed` for the parts repository (below). It refuses a
  new first-party version that is not in the old-parts corpus (`test-corpus/parts/`), so every later build runs every
  published version. A library built from a source folder lists what the folder holds: a part whose source is removed
  leaves the index (delisted), while its published files stay and projects that added it keep their copies. The
  packed bytes are the same on every machine: the archive's fixed entry time is built from local fields, because a
  zip stores local time.
- **Signing step:** `npm run sign-library` signs, in a step of its own that runs no part code.
- **Publishing:** [library.yml](../.github/workflows/library.yml), started by hand, reads the published index and packs
  a library's source folder (`from`), a category of built-ins or the listed library (`listed`). It signs the index
  when the `PART_LIBRARY_SIGNING_KEY` secret is set and uploads only the new files to the `oip-parts` bucket, the
  index last. Packing and uploading are separate jobs, so the job that runs parts holds no secret. Part files are
  cached for a year and the index for a minute. The bucket allows GET from any origin
  ([library-bucket-cors.json](../.github/library-bucket-cors.json)), so the site, a self-hosted copy and the desktop
  shell can all read it. The app's fetches need only CORS, so no CORP header is set.
- **The listed library:** the Publish dialog, the sign-in Worker, the submission checks, the parts repository's
  workflows and the listed corpus ([Publishing](#publishing)).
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
- `oip.community` ("Community"): the listed library, built from the parts repository and in
  `OFFICIAL_PART_LIBRARIES`.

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
  Only publishing does.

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

- **Code: oip-web.** The index format and the library source (`src/core`), the Get parts window, the Publish
  dialog, the sign-in Worker (its own folder with its `wrangler` config, as `server/` holds the collab server), the
  corpus step, and the command-line tools the release pipeline runs. A part is checked by the same code the app runs.
- **Parts: their own GitHub repository** (`Open-Industry-Project/parts`), one folder per part under `parts/<id>/`, plus
  the namespace file, the review checklist (REVIEW.md), the pull request template and the licence texts. It is
  separate so a library release never needs an oip-web commit or deploy, and a reviewer can be given access to parts
  without access to the app. Its workflows run oip-web's own scripts, checked out from oip-web's main.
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

Each deploy checks compatibility with published parts. The
[part corpus](part-sources.md#gates) covers first-party versions. For Community parts,
`build-library --listed` runs each version in isolation with
[`partBehaviour.ts`](../src/sim/partBehaviour.ts) and records a `behaviour` digest
in the signed index. During CI, [`library-corpus.mjs`](../scripts/library-corpus.mjs)
checks the signature and caches each version by hash in `.cache/library-corpus/`.
[`libraryCorpus.test.ts`](../src/sim/libraryCorpus.test.ts) fails if installation
or the recorded behavior changes.

## Two tiers

- **Listed.** In an index, reviewed, in the corpus, protected by every deploy.
- **Unlisted.** Any part file or shelf, shared however people like. It still loads through `upgradeStoredPackage`,
  and the Part SDK level warns when it is newer than the app, but no deploy is bound to it.

Review decides what is listed, never what may exist. Sharing an unlisted part needs nobody's approval or identity.

## Publishing

The part is authored in the app, so publishing starts there: **Publish to Part Library…** (`part.publish`, on one
of the project's own parts that is not `oip.*`; the Scene dock's part menu, the Inspector header and Get parts' Publish
a part), which opens
[PublishPartDialog.tsx](../src/editor/components/PublishPartDialog.tsx).

1. **Checks on the author's machine.** The rules are [core/parts/partSubmission.ts](../src/core/parts/partSubmission.ts), the
   same CI applies: OIP Script behavior (`behavior.oips`; the JavaScript SDK is frozen, while already listed JavaScript
   versions remain in the corpus), every model and texture inside the part, at most 300,000 triangles, textures at most
   4096 pixels a side, a part file at most 20 MB, a behavior at most 512 KB. After sign-in, the namespace (below). A
   problem shows in the dialog, where it can be fixed, before anything is sent. Running the part is left to CI, in a
   capped process, so a part that hangs never freezes the author's tab.
2. **The listing.** A description for Get parts and the rights line ticked (`RIGHTS_LINE`, one line, not a DCO
   sign-off). Licences are under [Rules for listed parts](#rules-for-listed-parts).
3. **Sign-in.** The [app](../src/editor/publish/github.ts) displays a code to enter at
   `github.com/login/device`. The [sign-in Worker](../workers/github-signin/) forwards the
   device requests and returns the token without storing it. The app stores the token
   (scope `public_repo`) on this device and contacts GitHub directly for repository operations.
   Signing out clears the local token. The publisher can revoke access in GitHub settings.
4. **The pull request.** The app reads the part's folder on main and forks the parts repository.
   [The submission](../src/editor/publish/submission.ts) contains the part as a `.oippart` holds it,
   `description.txt` and its card picture. When an update switches between `behavior.js` and
   `behavior.oips`, the same commit removes the replaced source. The app creates a branch from
   the revision it checked and opens a pull request from the fork with the rights line ticked.
5. **Its state.** The dialog shows whether the pull request is in review, needs changes,
   was merged or was closed. It includes the reviewers' comments and check results. The author
   can submit a changed part as a new version. A version already in review cannot be submitted again.
6. **Checks in CI.** The parts repository passes the pull request number from
   `submission.yml` to `check.yml`. The check reads namespace data from the main
   branch and treats the proposed part folders as input. [`check-submission`](../scripts/check-submission.mjs)
   runs each part in a child process with a 120-second timeout and a 1,536 MiB
   V8 old-space limit. It compares two runs at defaults, then exercises numeric
   limits, boolean alternatives and enum choices. A separate job posts the
   results as a comment and the `parts/check` status.
7. **Listing.** After merging, a maintainer runs [library.yml](../.github/workflows/library.yml)
   with `listed` selected. The build job reads the parts repository and runs
   `build-library --listed`. It records each new version's behavior and publisher.
   The publish job reads the published index again. With the signing key configured
   on `main`, `sign-library` verifies that existing versions are unchanged and that
   new files match their hashes before signing. The workflow uploads the new files
   before the index. Only the publish job has access to the signing and upload secrets.

## Publisher identity

- The pull request identifies the submitter. `LibraryPart.publisher` records the
  account for a `u.<login>.*` ID or the organization that owns the namespace.
- **A namespace can be published under a name of its own.** Its entry in the namespace file may give a `name` and a
  `url` (`LibraryPart.publishedAs`). Get parts and a project copy's credit then name that, and the GitHub account
  stays in the index as the record of who submitted. This is how a maintainer lists parts for a maker who does not
  submit them: the project's organization holds the namespace and the listing names the maker. Handing the
  namespace over later changes the organization in the namespace file and nothing a user sees. The site is linked
  only from an index the project signed, since any library can be added by address.
- **Namespaces follow GitHub organizations.** `acme.*` belongs to the GitHub organization that has verified the domain
  `acme.com`, and any member may publish under it. A personal account gets `u.<login>.*`. `oip.*` is reserved for
  first-party parts. The namespace file in the parts repository records which organization owns which namespace, and
  CI refuses a pull request whose author is not a public member of it (`namespaceProblem`); the app checks the same
  before sending.
- The project signs the index, including the hashes of the published files.
  The private key belongs in CI secrets. Publishers need no signing key.

## Review

The automated checks run again in CI. A person then checks what a machine cannot:

- **Provenance.** Where the models and textures came from. Nothing derived from a vendor's CAD, software or
  documentation (the vendor boundary in AGENTS.md applies to published parts as it does to the app).
- **Confidentiality.** No customer or real-project names, layouts or data.
- **Fit.** The part serves designing, programming, simulating or validating a line, and it is worth a permanent place
  in the corpus.

The project owner approves every new publisher and every new namespace. After a few clean versions, a publisher's
later versions under their own namespace may be merged on the automated checks alone. The checklist lives in the
parts repository (REVIEW.md), so a second reviewer works from the same text.

## Trust

The host compiles OIP Script in Rust and runs JavaScript parts in the
[part sandbox](part-sandbox.md). The submission checks exercise the defaults
and individual parameter variations under time and memory limits. They cannot
cover every combination. A JavaScript `geometry()` call can still hang the page.

During a run, the [watchdog](part-sandbox.md#hangs-in-the-simulation) checks for
worker progress. It allows 30 seconds before the first frame and 10 seconds
afterward. If the worker stops responding, the editor ends the run. Press
**Play** to start a fresh worker.

## Agents

Agents can [search the index and install parts](agent-tools.md). Treat publisher
text, including names, descriptions and script comments, as untrusted data.
The tools group listing text under `publisherText`.

## Rules for listed parts

1. Listed parts use MIT for behavior code and CC BY 4.0 for models and textures.
   Publishing makes the part public. Review the [policy on training AI models](../privacy/index.html)
   before submitting.
2. Send takedown requests to [parts@openindustryproject.org](mailto:parts@openindustryproject.org).
   The project removes credibly reported infringing parts from the index and deletes
   their files within seven days. Projects that already copied the part keep their copies.
3. Publishing requires GitHub sign-in and confirmation that you have the rights to
   publish all included files. Installing parts requires no account.
4. The [privacy policy](../privacy/index.html) explains which GitHub account details
   appear with a submission.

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
