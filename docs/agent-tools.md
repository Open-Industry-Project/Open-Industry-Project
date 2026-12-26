# Agent tools for the desktop editor

> The desktop app serves these tools over the Model Context Protocol (MCP).
> Code: [src/editor/agent/tools.ts](../src/editor/agent/tools.ts) (registry, scene, catalog, tags, tests),
> [editTools.ts](../src/editor/agent/editTools.ts) (`apply_edits`),
> [partTools.ts](../src/editor/agent/partTools.ts), [programTools.ts](../src/editor/agent/programTools.ts),
> [controllerTools.ts](../src/editor/agent/controllerTools.ts), [machineTools.ts](../src/editor/agent/machineTools.ts),
> [simTools.ts](../src/editor/agent/simTools.ts), [recordingTools.ts](../src/editor/agent/recordingTools.ts),
> [viewTools.ts](../src/editor/agent/viewTools.ts), [tutorialTools.ts](../src/editor/agent/tutorialTools.ts),
> [desktopAgent.ts](../src/editor/agent/desktopAgent.ts) and
> [apps/native/src/services/mcp.rs](../apps/native/src/services/mcp.rs) (MCP transport and project tools).
> Gates: `src/editor/agent/*.test.ts`, `node apps/native/services.test.mjs`, `cargo test --manifest-path apps/native/Cargo.toml -p oip-native`.

## Why

An MCP client can inspect the open editor, apply atomic batches of layout and program edits, and run deterministic project tests against unsaved changes. The client supplies the model and manages its credentials. For work on a project folder without an editor session, use the [command-line tools](cli.md) or [Core API](core-api.md).

## Connecting a client

Open **Settings > Connections > Agent connections** in the desktop app, enable the service and confirm the system prompt. **Help > Agent Connections...** opens the same setting.
**Any local program can read and edit projects and operate the simulation while the service is enabled.**
Turn it off when finished. Access lasts for this editor session and survives a project switch made through `open_project`. Set `OIP_MCP=0` to prevent enabling it.

Copy **`http://127.0.0.1:5189/mcp`** into the client. The server uses Streamable HTTP with JSON responses. Protocol version `2026-07-28` uses per-request `_meta`. Supported older versions use `initialize`.

| Client | How |
|---|---|
| Claude Code | `claude mcp add --transport http oip http://127.0.0.1:5189/mcp` |
| Cursor | `~/.cursor/mcp.json`: `{ "mcpServers": { "oip": { "url": "http://127.0.0.1:5189/mcp" } } }` |
| VS Code | `.vscode/mcp.json`: `{ "servers": { "oip": { "type": "http", "url": "http://127.0.0.1:5189/mcp" } } }` |
| Claude Desktop | `claude_desktop_config.json`: `{ "mcpServers": { "oip": { "command": "npx", "args": ["-y", "mcp-remote", "http://127.0.0.1:5189/mcp"] } } }` |

The [build-a-line skill](../.claude/skills/build-a-line/SKILL.md) covers layout, wiring, programming and tests. The [make-a-part skill](../.claude/skills/make-a-part/SKILL.md) covers part definitions. Use `get_guide` for the current project and `get_part_sdk` for part capabilities.

## Choosing a part behavior

Write new parts in OIP Script for PLC tag logic, physical devices, drives, encoders, [parametric rig links](part-authoring-guide.md#parametric-rig-links) and procedural meshes. The JavaScript SDK is frozen, and support for JavaScript parts ends on February 1, 2027. `check_part` and `save_part_definition` refuse a new JavaScript part, and refuse to replace OIP Script with JavaScript. Keep the existing source format only for routine edits on a legacy JavaScript part, or convert it with [javascript-migration.md](javascript-migration.md).

1. Call `get_part_sdk({ capabilities: "oip" })` for syntax, limits, diagnostic codes and example keys.
2. Call `get_part_sdk({ example: "sensor-debounce" })` (or `"array-io"`, `"cycle-counter"`, `"roller-conveyor"`) for a working `manifest`, `behavior` and checkpoint `sequence`.
3. Call `check_part({ manifest, behavior, sequence })`. Fix compiler errors by `diagnostics[].code`, `message`, `line` and `column` (1-based; UTF-16 columns).
4. Save with `save_part_definition`, place with `apply_edits` (`op: "add"`), visually verify with `capture_view`, and prove behavior with `run_test`.

Large interfaces are bounded automatically: `get_scene` returns up to 200 parts (filter by `package`, `within` or `parent`) and previews 32 tags per part; `get_catalog({ id })` and `get_scene({ id })` page parameters 200 at a time via `names` or `offset` / `nextOffset`; `get_tags` returns at most 2,000 values without `names`.

## The tools

The desktop MCP server exposes **37 tools** (35 editor tools + 2 native project tools), keeping read-only tools strictly separated with MCP's `readOnlyHint: true`.

### Orientation, visual and scene

| Tool | RO | Does |
|---|---|---|
| `get_guide` | yes | Project units, wired tags, placed parts, ST rules, test spec schema and tool workflow. |
| `get_context` | yes | Current selection, isolated part, PLC cursor, run state, camera pose, active walkthrough and edit review status. |
| `get_problems` | yes | Compile, wiring, part and layout problems, plus recent physical `flowFacts` and folder sync errors/notes. |
| `capture_view` | yes | Clean 3D screenshot (`parts?`, `from?`, `keepCamera?`, or `from: "window"` for full UI). Pass `time` (sim seconds) to capture a recorded frame. |
| `get_scene` | yes | List placed parts (`package?`, `within?`, `parent?`), pass `id` for one part's full params/declarations (or building perimeter/dock doors), or pass `line: true` for the material-flow graph. |
| `get_catalog` | yes | List placeable packages (`query?`), inspect one package's declarations and frame (`id`), read its source (`id` + `source: "outline"\|"manifest"\|"behavior"\|"all"`, `lines?`), or list the desktop parts shelf (`external: "shelf"`). |
| `apply_edits` | no | **Atomic batch authoring** in one undo step (`edits[]`). Ops: `add` (with optional `ref` usable as `"$ref"` in later ops, `onto`/`port` to snap), `update` (pose/name/params + optional `onto`/`near`/`port`/`snap`), `delete`, `duplicate`, `set_program` (whole or `pou`), `rename_tag`. Fails cleanly with no partial commit. |
| `undo` | no | Undo or redo (`redo: true`) the agent's own latest `"Agent: ..."` step. Refuses user steps. |

### PLC program, controllers and machines

| Tool | RO | Does |
|---|---|---|
| `get_program` | yes | Read full PLC source, one POU (`pou: "list"` or `"<name>"`), a named device (`plc`), or dry-run compile/wiring checks (`checkSource`). |
| `set_program` | no | Replace full PLC source or one POU (`pou`, `before?`, empty `source` deletes), optionally on a named device (`plc`). One undo step. |
| `get_controllers` | yes | List `main`, `named` and `devices` controllers, instances and part counts. Pass `ioCsv: true` to include addressed hardware I/O as CSV. |
| `configure_controller` | no | Actions: `set_task`, `assign_parts`, `set_runs_on`, `run_instance`, `assign_io` (auto-assign or import CSV). One undo step. |
| `get_machines` | yes | List attached machines, ports, parameters, connections and live virtual PLC states. Pass `root` (+ `anchor?`) for port suggestions, or `previewConnection` to preview connecting two ports. |
| `edit_machine` | no | Stopped-state machine edits in one undo step. Actions: `configure`, `attach`, `assign_plc`, `set_port`, `connect`, `disconnect`. |

### Parts, assets and robots

| Tool | RO | Does |
|---|---|---|
| `get_part_sdk` | yes | OIP Script capabilities (`capabilities: "oip"`), working examples (`example`), authoring-guide `section`, or TypeScript SDK `symbol`. |
| `check_part` | yes | Validate a draft part without saving, with rig advice, footprint, optional `load` clearance and component checkpoint `sequence`. |
| `save_part_definition` | no | Create a new part definition (omit `id` or pass `create: true`, requires `name`) or edit/fork an existing one (`id` + `behavior`/`behaviorEdits`/`manifest`/`links`/`joints`). |
| `import_asset` | no | Desktop only: import `.urdf`/`.xacro` as a new robot part, `.glb`/`.step`/`.stp`/`.usd*` onto a rig link (`id` + `link`), or a sim-ready `.glb` as a new part (omit `id` + `link`). |
| `robot_pose` | yes | Inverse kinematics with `target` (`down?`, `yawDeg?`, `from?`, `waypoint?`) or forward kinematics without `target` (`row?`, `waypoint?` or idle), reporting `passesThrough` clearance. |
| `manage_part_library` | no | Changes to the project's parts, not undo steps: `install_shelf`, `put_on_shelf`, `update_from_app`. |

### Live simulation, events and recordings

| Tool | RO | Does |
|---|---|---|
| `control_sim` | no | Live simulation control (never edits the document). Actions: `run` (Play or resume), `stop`, `pause`, `step` (`steps`, `seconds`, `until`, or `untilBreakpoint: true`), `rewind` (`time`: pauses and takes the run itself back, dropping its later recording), `apply_program` (puts the edited project program into the running PLC, keeping its variables; the edit may add variables but not I/O or tasks), `machine_plc` (`name`, `plcAction`), `show_replay` (`time`, `cargo?`). Projects with JavaScript parts refuse `rewind`. |
| `get_tags` | yes | Live PLC Watch values (`names?`, max 2,000 unnamed), task `scanTimes` and active `forces`. |
| `write_tag` | no | Write once (`mode: "once"`), hold force (`mode: "force"`), or release forces (`mode: "release"`), single or batched via `writes[]`. |
| `trace_tags` | yes | Scan-by-scan changes of up to 64 PLC variables over 0.1–30 s wall time. |
| `get_cargo` | yes | Live cargo poses, size, colour, tilt, heading (+ velocity and touching while paused). Optional `within` box. |
| `get_simulation_events` | yes | Physical flow events (latest first, optional `id` or filters `kind`/`part`/`cargo`/`beforeId`), `ignoreRules`, `breakpoints` and `lastHit`. |
| `configure_events` | no | Replace session `breakpoints` (`kinds: []` clears) and/or `add`/`remove` a saved project event `ignore` rule. |
| `inspect_recording` | yes | Retained recording info (or `includeInputs: true` + `offset`), exact or `sampled: true` state at up to 20 `times`, exact/sampled `signal` history, or cargo `trajectory`. |
| `retest_run` | yes | Verify recorded baseline (`baselineOnly: true`) and re-run the current editor PLC program against the recorded inputs and layout. |

### Tests, tutorials, sync and projects

| Tool | RO | Does |
|---|---|---|
| `run_test` | yes | Deterministic headless physics + PLC test run (`spec?`, `variants?`, `trace?`, `cargo?`), or `listOnly: true` to list kept specs. |
| `manage_test` | no | `save` a named spec, `delete` by name, or `from_run` to convert and verify the current/last recorded run as a regression test. |
| `list_tutorials` | yes | List kept project tutorials and return the tutorial/walkthrough format vocabulary (`format`). |
| `manage_tutorial` | no | `save` or `delete` a project tutorial (not an undo step). |
| `show_walkthrough` | yes | Show a temporary step-by-step walkthrough in the Lesson panel (nothing saved). |
| `get_comments` | yes | Review comments pinned to parts and spots, with replies and the saved view; open ones by default (`number`, `status`, `part`, `type`, `author`). |
| `write_comments` | no | Batch of `add`, `reply`, `edit` and `withdraw` (not an undo step). Only a person can resolve a comment ([comments.md](comments.md)). |
| `sync_folder` | no | Sync files written directly into the desktop project folder into the editor. |
| `list_projects` | yes | Native host: list recent and default-folder projects, marking the open one. |
| `open_project` | no | Native host: open a project by name or folder path, or pass `create: true` to start a new empty project. |

### Batch authoring example (`apply_edits`)

Place a conveyor, mount a photo-eye on it and attach a program in one atomic call and one undo step:

```json
{
  "label": "add infeed line",
  "edits": [
    { "op": "add", "ref": "infeed", "package": "oip.roller-conveyor", "position": [0, 0.8, 0], "params": { "length": 3, "runTag": "Run" } },
    { "op": "add", "package": "oip.photo-eye", "onto": "$infeed", "params": { "blockedTag": "Eye" } },
    { "op": "set_program", "source": "VAR_INPUT Eye : BOOL; END_VAR\nVAR_OUTPUT Run : BOOL; END_VAR\nRun := NOT Eye;" }
  ]
}
```

### Comparing test variants (`run_test`)

```json
{
  "spec": { "duration": 10, "checks": [{ "tag": "BeltRun", "at": 9, "equals": false }] },
  "variants": [
    { "name": "baseline" },
    { "name": "stop", "inputs": [{ "tag": "Stop", "at": 8, "value": true }] }
  ],
  "trace": ["BeltRun"],
  "cargo": [7.5, 9]
}
```

Cargo rows from `get_cargo`, `run_test` and `inspect_recording` include `shellBounds` (`min` and `max` world limits in metres) while a parcel has a deforming shell.

### Checking a robot waypoint

Pass `target` and `waypoint` to `robot_pose` ([robotAgentTools.ts](../src/editor/agent/robotAgentTools.ts)) to check moves into and out of that waypoint including any carried load. The solver preserves the starting arm configuration unless reach or clearance requires switching (`changedFor`, `avoided`). If `clear` is false, inspect `passesThrough` and adjust the robot or target before saving.

## Working beside a person

[Agent activity](../src/editor/components/AgentActivity.tsx) appears at the bottom of the editor.

- During a call, the indicator names the tool. After the first edit, it shows the number of changes.
- **Review** [compares the current project](../src/editor/agent/agentReview.ts) with the version before the first edit.
- **Keep** closes the review and leaves edits in History. **Revert** undoes the agent's steps in History.

Only the user can choose Keep or Revert. Check `get_context` for the pending review and [last decision](../src/editor/agent/agentSession.ts) before making further changes.

## The rules

- **Edits use the editor's undo history.** Scene and program tools write through `commit` / `commitProgram` as one `Agent: ...` step. View-only editors reject edits.
- **[Operations leave the document unchanged](document-and-run.md).** `control_sim` and `write_tag` add no undo step.
- **Check test inputs.** `run_test` warns when an input names a variable the test cannot drive (declare it `VAR_INPUT` or wire a part tag).
- **The folder and tools are one project.** Check `sync_folder` for `folderError` and `stoppedRun` after writing files directly to the project folder.
- **Native shell tools.** `capture_view` and `import_asset` use `AgentShell` ([bridge.js](../apps/native/src/services/bridge.js)). [mcp.rs](../apps/native/src/services/mcp.rs) handles `list_projects` and `open_project`, waiting up to 60 s after an editor reload.
- **Strict schemas.** `callAgentTool` rejects unknown arguments. Read-only tools are listed in `READ_ONLY_TOOLS` in [tools.ts](../src/editor/agent/tools.ts).

## Security

The server listens only on loopback (`127.0.0.1:5189`), requires JSON POST to `/mcp`, checks `Host`, and rejects requests with an `Origin` header. **There is no per-client authentication.**

- `capture_view` with `from: 'window'` captures visible dialogs and panels.
- `import_asset` reads local GLB, STEP, USD, URDF and Xacro files (up to 200 MiB including companion files via [model.rs](../apps/native/src/services/model.rs)).
- `open_project` opens recent or default-folder projects immediately, asks confirmation for folders elsewhere, and creates new folders under the default projects folder when `create: true`.
- On Windows these tools refuse a network path (`\\server\share`, `\\?\UNC\...`) or a device path before any file call, since opening one offers that computer the user's Windows login. `open_project` opens a network folder only if it is in the user's recent projects. An import leaves out a mesh that a URDF names on a network path. The check reads the path's text, so it does not cover a mapped drive or a local link that leads to a server ([network_path.rs](../apps/native/src/network_path.rs)).

## Limits

- **Desktop session required.** For unattended runs, use [`test-project`](cli.md#checking-a-project) or the [Core API](core-api.md).
- **Standalone part checks.** `check_part` runs sequences for OIP Script logic, passive rig links and declarative components; use `run_test` for named controllers and JS callbacks.
- **Ladder editing.** Use `set_program` with `pou` and the [ladder text format](ladder.md).
