# Versioning and migrations

Open Industry Project deploys continuously from `main` and does not use manual SemVer milestones for the app.
Builds are identified by commit date and short commit SHA. Compatibility is tracked per file format and API
surface rather than by a single app version.

## Build identity

Every user-facing build stamp derives from the UTC date of the commit (`YYYY.M.D`, unpadded) and the short git
SHA ([scripts/lib/build-id.mjs](../scripts/lib/build-id.mjs) and [apps/native/build.rs](../apps/native/build.rs)).

| Surface | Format | Example |
|---|---|---|
| Editor **Settings > About** ([buildStamp.ts](../src/editor/buildStamp.ts)) | `Build YYYY.M.D (<sha>)` | `Build 2026.12.20 (ef32eec1)` |
| MCP `serverInfo.version` and Live link `/v1/hello` | `YYYY.M.D+<sha>` | `2026.12.20+ef32eec1` |
| Standalone test runner (`oip-test-project.mjs`) | `YYYY.M.D+<sha>` | `2026.12.20+ef32eec1` |
| Installers and the update feed ([native-release.mjs](../scripts/native-release.mjs)) | `YYYY.M.N`, the month's Nth release | `2026.12.10` |
| Windows MSIX and PE file version | `YYYY.M.D.<run_number>` | `2026.12.20.42` |
| macOS app bundle (`CFBundleShortVersionString` / `CFBundleVersion`) | `YYYY.M.D` / `YYYY.M.D.<run_number>` | `2026.12.20` / `2026.12.20.42` |

Private `package.json` manifests stay at `0.0.0` so build scripts never fall back to a stale placeholder.
Unpublished Rust workspace crates stay at their manifest versions to avoid lockfile churn and cache invalidation.
Without git metadata, build strings fall back to `0.0.0-dev` (or `0.0.0.0` where an OS requires numeric fields).

## Compatibility surfaces

The app build date never gates file loading. Each surface carries its own monotonic number or content hash:

- **Project format** ([src/core/project/project.ts](../src/core/project/project.ts)): integer `PROJECT_VERSION`
  and feature-gated format numbers (`DEVICE_PROJECT_VERSION`, `PARAMETER_PROJECT_VERSION`,
  `COMMENT_PROJECT_VERSION`). An older build refuses a higher number by name instead of saving back a truncated file.
- **Part package format** ([src/core/parts/partUpgrade.ts](../src/core/parts/partUpgrade.ts)): integer
  `PACKAGE_FORMAT` and `PACKAGE_UPGRADES` steps that translate older stored manifests on load.
- **Part SDK level** ([src/core/parts/partSdk.ts](../src/core/parts/partSdk.ts)): integer `PART_SDK_LEVEL`
  (`packages/part-sdk/package.json` uses `0.<level>.0`). Parts are stamped with the level they last changed under
  so an older build warns when a part may use newer APIs.
- **Project part copies** ([part-sources.md](part-sources.md)): every project holds its own copy of each part
  it uses, stamped with `origin` content hashes. Updating the app leaves existing lines unchanged until someone
  reviews and accepts part updates.
- **Collaborative rooms** ([src/collab/schema.ts](../src/collab/schema.ts)): rooms record the newest editor's
  commit timestamp (`__BUILD_TIME__`), so an older browser tab switches to view-only until it reloads.
- **Static assets** ([src/core/assetVersions.ts](../src/core/assetVersions.ts)): models, textures and thumbnails
  carry content hashes (`?v=<hash>`).

## Rolling updates and dated snapshots

The web app deploys from `main` when CI passes. The desktop app is released by hand from `main`, and installed copies
[update from the release feed](native-desktop.md#updates). An MSIX signed with an update address updates through
Windows App Installer, with strictly increasing `YYYY.M.D.<run_number>` versions.

Teams and CI pipelines that need a fixed target during commissioning can pin a dated snapshot (such as a monthly
`YYYY.MM` release tag) along with the matching desktop package and standalone `oip-test-project.mjs` runner.

## Migrations

Upgrading a project works in two tiers:

1. **Deterministic upgraders in code.** Container, manifest and scene shape changes are translated automatically
   on load (`validateProject`, `PACKAGE_UPGRADES`). These upgrades run offline, immediately and reproducibly.
2. **Agent-assisted semantic migrations.** Changes that depend on intent, such as rewriting a custom OIP Script
   or JavaScript part after an SDK change or updating PLC logic for a breaking built-in part update, rely on the
   editor's inspection tools (`partChanges`, `updateImpact`, [agent tools](agent-tools.md)) and headless
   [project tests](project-tests.md) (`test-project`) to verify that line behavior still matches expectations before
   the user accepts the migration.
