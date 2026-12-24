# Contributing

By contributing, you agree to license your work under the [MIT License](LICENSE).
Check that you have the right to submit all code, assets and examples under that license.

## Before You Build

- **Check for related work.** Search open and closed issues and pull requests first.
  If someone has already proposed the change, join that discussion.
- **Ask before you build** a new feature, a new dependency, a new part in the catalog or a change to
  a default (a key binding, a setting, how a tool behaves). Open an issue, and build it once a
  maintainer agrees. These are the changes most often declined after the work is done. A bug fix
  needs no issue.
- **Fix the cause.** When the right fix is in a lower layer than the one where the bug shows, say so
  on the issue instead of working around it in the caller.

## Setup

Node 24 or newer is required (CI uses it, and some speed tests fail on Node 22). `.nvmrc` pins
24, so `nvm use` picks it up. The end-to-end tests also need Playwright's Chromium, installed once.

```sh
npm ci
npx playwright install chromium   # only needed for the e2e tests
npm run dev                       # landing page at /, editor at /app/
```

The browser and headless project runner use the checked-in WebAssembly modules. Node is enough for normal web
development, part authoring and project tests. The [desktop app](docs/native-desktop.md) builds native Rust
libraries and has separate prerequisites.

The ST oracles, WSL and the PLC-in-the-loop scripts in [docs/cli.md](docs/cli.md) are optional.

## Rebuilding the Engine

For changes to the Rust modules, install Rust with Cargo and run
`rustup target add wasm32-unknown-unknown` once. Run the relevant build from the repository root.

| Change | Command | Output to include with the source |
|---|---|---|
| Runtime, kernel, motion, guided or contact physics, PLC compiler | `npm run build-engine` | Generated modules in `src/core/`, `src/sim/` and `src/plc/`, plus the contact Wasm and hash in `engine/contact/` |
| Renderer or shaders | `npm run build-renderer -- --setup` on first use, then `npm run build-renderer` | WebGPU and WebGL 2 Wasm, bindings and hashes in `engine/renderer/web/` |

Both builds use `engine/motion/` and include the workspace manifest and lockfile in their
source checks. Run both after changing those shared inputs. The renderer setup installs the
matching `wasm-bindgen` CLI under `engine/target/`. Include any updated third-party notices
from the build. The normal `npm run build` packages the existing modules.

`npm test` checks the source and artifact hashes without compiling Rust. To run the checks
separately, use `npm run build-engine -- --verify-source` and
`npm run build-renderer -- --verify-source`. For simulation changes, `npm run build-engine -- --test`
also builds and tests the Rust code and checks [native replay](docs/native-replay.md).
See [renderer verification](docs/renderer-parity.md) for the GPU checks.

## Before Opening a Pull Request

Run `npm run check` for the checks below. It runs the remaining checks after a failure and
summarizes failures at the end. For a shorter local run, `npm run check -- --quick` skips
the production build and the collaboration server's tests.

```sh
npm run health                   # lint plus checks for new import cycles and hook dependency warnings
npm run typecheck                # tsc -b
npm test                         # vitest unit tests
npm run test:cli                 # subprocess CLI integration tests
node e2e/verify-repo-self-contained.mjs  # no tracked file imports a file the repo doesn't carry
(cd server && npm ci && npm test)        # the collab server's tests
npm run capabilities -- --check  # the published ST capability list matches the engine
npm run build-part-sdk -- --check  # packages/part-sdk matches src/core
npm run build-parts -- --check   # compiled parts match their behavior.oips sources
npm run bake-walls -- --check    # the baked wall lighting is current
npm run test-project -- examples/projects/start-stop-motor  # the worked example project
node scripts/check-test-project-package.mjs  # standalone runner matches test-project
node scripts/audit-deps.mjs      # checks shipped dependencies against the npm registry
npm run build                    # production build, also checks the asset and JS size budgets
```

The health check compares static relative imports in production TypeScript and React hook dependency warnings
with [the baseline](scripts/health-baseline.json). A new cycle group or hook warning fails CI. After resolving
findings, run `npm run health -- --update` to remove them from the baseline. This command refuses to accept new findings.
File length warnings remain advisory.

Prioritize simulation accuracy in permanent tests. For example, check how far a box travels at a
known belt speed after it settles. Check routine UI changes in the app or run a focused browser
script directly, such as `node e2e/verify-first-load.mjs`.

For changes to rendering, physics or essential editor workflows such as saving projects or showing
live PLC values, also run `npm run build && npm run gates`. These checks need a real GPU and a quiet
machine. If you can't run them, say so in the PR and a maintainer will run them before merging.

The PLC budget test measures how compilation and diagnostics scale when a program grows from
400 to 1,600 stations. Some demo-scene tests also have time limits. On a busy machine, rerun a
failing timing test in isolation. For the PLC budget, run `npx vitest run src/plc/largeProgramBudget.test.ts`.

If the typecheck passes locally but fails in CI, delete the `.types/` folder and run it again:
`tsc -b` caches results there and the cache can go stale.

## Code Layout

`src/` is split into layers, and [eslint.config.js](eslint.config.js) checks which layers can
import which. A lint error about imports usually means the code is in the wrong layer.

| Layer | What it holds | May import |
|---|---|---|
| `src/core/` | simulation, scene and PLC logic with no UI | nothing below: no DOM, graphics, React or physics bindings |
| `src/sim/` | part execution, controller integration, physics and frame publication | `core`, Rust simulation modules, `plc` |
| `src/render/` | scene tables, viewport and input | `core`, asset decoders, Rust renderer |
| `src/editor/` | the React UI | anything |
| `src/plc/` | IEC languages, compiler bindings and typed PLC execution | `core` |
| `src/collab/` | Yjs live editing | `core`, `editor`, `yjs` (not `plc`, `sim` or `render`) |

`core` is shared by the browser and desktop app, so it has to stay portable and deterministic.
Keep shared transforms in [affine.ts](src/core/geometry/affine.ts). [docs/architecture.md](docs/architecture.md) explains how the browser and
desktop versions share the same core.

Outside `src/`: `index.html` (the landing page), `app/` (the editor), `plc/` (the generated PLC
language page) and `guides/` are the website's pages. Vite builds each one at the URL its folder
names, which is why they sit at the repo root. [`engine/`](engine/) holds the Rust sources.
`apps/native/` is the desktop app and `server/` is the live-collaboration server.

## Rules to Know

Breaking these causes bugs that the tests won't catch. [AGENTS.md](AGENTS.md), the guide for AI
coding agents, has the full list with the reasoning behind each one.

- Update the viewport through [SceneTable](src/render/scene/table.ts). Resolve numeric rows at submission
  because a table resize can move them. The Rust viewer owns GPU resources and recorded commands.
- Keyboard shortcuts go in [src/core/keymap.ts](src/core/keymap.ts), never an inline `e.key`
  check, so they show up in the shortcuts panel. Movement keys like WASD use `e.code` so they
  work on non-QWERTY keyboards.
- App actions (save, undo, delete and so on) go in [src/editor/commands.ts](src/editor/commands.ts),
  which the toolbar, menus and command palette all read from.
- Editing a file in `src/render/` reloads the whole page in dev, on purpose: hot-reloading render
  code with a live WebGL/WebGPU context corrupts the view.
- The build fails if assets or startup JavaScript grow past their budgets, and `npm run gates`
  budgets draw calls. Raising a budget is fine, in the same commit as the change that needed it.
- Comments say what the code does and why, briefly. Keep the reason a choice was made (a
  measurement, the bug a guard prevents); leave out the history of how it got there, dates and
  "used to" stories, which belong in the commit message.

## Vendor Software and Customer Code

- The PLC engine implements a subset of IEC 61131-3, a subset of the PLCopen motion function
  blocks and the PLCopen XML 2.01 exchange format. It is not certified. Vendor systems are
  connection targets, never the specification.
- Develop and test against open-source tools. The [vendor boundary](AGENTS.md#vendor-boundary-copyright-and-eula)
  permits a limited connection check with a licensed runtime. Ask before starting a vendor
  service or changing its run mode.
- Never commit a file a vendor's tool produced, a customer's program, or names or logic taken from
  one.
- A vendor's product name identifies that product, never a feature of ours. Don't copy a
  vendor's logos, icons, colours or other trade dress.

## Testing Asset and Loading Changes

`npm run dev` serves files as-is, without production's compression, headers or caching, and
`vite preview` ignores the host config too. Most "works in dev, broken in production" bugs come
from this. To test closer to production:

```sh
OIP_DEV_PROD_ASSETS=1 npm run dev   # dev server, but models and textures come from dist/
npm run preview:prod                # the production build with the real host config
npm run preview:slow                # the same, on a throttled connection
```

## End-to-End Tests

Run individual Playwright scripts with Node, for example `node e2e/verify-first-load.mjs`.
For a batch of development checks, start a shared server with `npm run e2e:server`.
Checks that need a production build or an isolated server manage their own.

Results can be unreliable if you edit files in `src/` while tests are running, because the dev
server reloads the page mid-test. For screenshots of the 3D scene, use `cleanShot()` from
[e2e/\_shot.mjs](e2e/_shot.mjs), which hides the UI that a plain `page.screenshot()` captures.
For a video of a project's run, `npm run shot-project -- <folder> --test <name> --clip 0-10` makes an MP4 from
those shots, and `--beside <earlier.mp4>` sets it beside one made before your change ([docs/cli.md](docs/cli.md)).

## Making Parts

Start with the [part author's guide](docs/part-authoring-guide.md). Update it when extending
OIP Script. The [JavaScript part SDK](packages/part-sdk/) is frozen and support for it
ends on February 1, 2027, so write new parts in OIP Script. Keep part behavior deterministic.
In JavaScript callbacks, use `ctx.simTime` and `ctx.rng()` for simulation time and random values.

For catalog parts, edit `behavior.oips` and `rig.json` directly. The script's `draw` block
defines the visual geometry. Run `npm run build-parts` to refresh the OIP Script compiler cache.
After changing a built-in part, model or texture, run `npm run parts:record` and commit the
generated changes with the source. Each project keeps a copy of the parts it uses. The
repository keeps a compatibility record for every shipped version.

Quick headless checks, no browser needed: `npm run catalog` (parts and their PLC signals),
`npm run check-st -- <path...>`, `npm run validate-project -- <path>`,
`npm run check-wiring -- <path>` and `npm run test-project -- <folder>`.

## Design Docs

Read the relevant design doc before making big changes to a system:

- [architecture.md](docs/architecture.md)
- [Simulation runtime and physics selection](docs/unified-engine.md)
- [PLC compiler and typed execution](docs/plc-typed-storage.md)
- [scene-composition.md](docs/scene-composition.md)
- [collab.md](docs/collab.md)
- [Renderer architecture and parity tests](docs/renderer-parity.md)
- [cdn-runbook.md](docs/cdn-runbook.md)

## Small fixes and translations

A focused fix for a typo or a confusing label is welcome. For a missing translation, pick a language
from [the shipped packs](src/editor/locales/) and run `node scripts/i18n-extract.mjs --missing fr`
with its tag. The command prints the untranslated messages in English. Translate the entries you
want to contribute in `src/editor/locales/locale-fr.json`, keeping the keys and placeholders intact.
Include all forms of each plural you translate. Other messages can stay in English.
Keys that start with `partText.` are the built-in parts' names, settings and hover texts. Keep the units, `X`/`Y`/`Z` and a
trailing `(...)` in those as they are.

Run `node scripts/i18n-extract.mjs --missing <tag>` to inspect untranslated entries. If you use AI, review the wording in
the app and mention the tool in your pull request.

## AI-Assisted Contributions

AI-assisted contributions are welcome. Review the entire change, run the checks above and
be ready to explain the result. Open issues and pull requests yourself. In the PR, describe
which tools you used, what they helped with and how you verified the change.

Give your assistant [AGENTS.md](AGENTS.md) and the
[contributing skill](.claude/skills/contributing/SKILL.md) for repository conventions and the review process.

## Pull Requests

- Keep each PR focused on one change, and explain why you made it, not only what it does.
- Fill in every section of the [PR template](.github/PULL_REQUEST_TEMPLATE.md). The web form starts from it;
  `gh pr create --body` does not, so copy its headings into your description. A check fails a PR that leaves a
  section empty and says which ones on its run page; it runs again when you edit the description.
- If you changed behavior, mention how you tested it (which gates you ran, which scene you
  tried, any before and after numbers).
- Never edit an expected value, loosen a limit or turn a test off to make a check pass. When an
  existing expectation was wrong (an assertion, a speed floor, a budget, a recorded result under
  `test-corpus/` or `__snapshots__/`), change it and add a line `Test change: <reason>` to the
  description saying why the old one was wrong. The description check asks for that line. New tests
  need none.
- If you find a new trap that tests don't catch, add it to [AGENTS.md](AGENTS.md).

## Bugs and Feature Requests

Open an issue from one of the templates. Report security issues privately, as
[SECURITY.md](SECURITY.md) describes.
