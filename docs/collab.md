# Collaborative editing and invite links

Several people can edit one project over a WebSocket connection. The editor uses Yjs to
merge changes and Hocuspocus to synchronize them with the [server](../server/index.mjs).

**Treat edit links as passwords.** Anyone with either link can read the scene, PLC program
and part code, and can [watch a run](live-share.md), including live controller values.
Keep both kinds of link out of screenshots, logs and public issues.

| Link | Access |
| --- | --- |
| Edit (`?room=e-<uuid>`) | Edit the project, run it or follow another editor's run. |
| View (`?room=r-<hash>`) | Watch the project, follow a run or run a private simulation. |

The view link contains the document name, derived from the edit secret. The server grants
writes only when the supplied token hashes to that name. Changing `?view` cannot grant
edit access. The client opens unprefixed room IDs in solo mode. The server accepts only
document names of the form `r-<64 lowercase hex digits>`. See [rooms.ts](../src/collab/rooms.ts)
and the [access tests](../e2e/verify-collab-auth.mjs).

To retire both links, choose **File > Stop Sharing This Project** in the profile that
shared it. The owner token is separate from the edit link. If the server cannot close the
room, the app warns that the old links will still work. A successful close preserves
the owner's project. Share it again to create fresh links.

## How it works

- The browser normally stores a solo project's [working copy](projects.md#the-browser-working-copy)
  in IndexedDB. It loads the collaboration code when a room opens.
- Opening a room connects a Yjs document to Hocuspocus and to an offline IndexedDB
  cache. [The schema](../src/collab/schema.ts) stores parts in maps, part order in an
  array and project metadata in `meta`. Each position axis can merge independently.
- [The bridge](../src/collab/bridge.ts) translates local commits into small
  [Yjs updates](../src/collab/diff.ts). It applies incoming changes with `store.applyRemote()`,
  without creating undo entries or sending the changes back. During a local drag the
  bridge defers remote changes. On release, `rebaseLocalChange` writes only the affected
  parts, so a local click cannot accidentally commit a peer's unfinished drag.
- **Share** creates an edit secret and marks the originating tab to populate the
  empty room. Opening a link in another tab never uploads that tab's solo project.
  If the server loses a room, the original profile waits for the server to confirm
  it is empty before restoring the project. An empty browser cache alone is insufficient.
- **Sharing the demo.** [demoRoom.ts](../src/collab/demoRoom.ts) records a fingerprint
  in `meta.demoSeed`. A newer editor can update an untouched demo after the server
  syncs. Concurrent upgrades use the same derived Yjs client ID to avoid duplicates.
  The first edit changes the fingerprint and prevents later automatic replacements.
  The sharer's projects list stays unchanged.
- **View-only access.** The server rejects writes from viewers. The store drops every authoring `commit`
  and `loadScene` (`EditorStore.setReadOnly`). The bridge is constructed read-only, so it
  never pushes to the doc and installs no undo writer (`CollabBridge(..., readOnly=true)`).
  Viewers receive document and presence updates without populating empty rooms.
- Each tab starts with a random animal name and color. **Your name** in Settings
  or the people menu overrides the name and saves it in `localStorage`.

### What's shared vs. local

- **Shared content.** The room holds the scene, part order, part packages and the ST program.
  Editors co-edit the program as `Y.Text`. The room's `Y.UndoManager` limits Ctrl+Z
  to local edits.
- **Part Editor.** While the editor shows a single part, the project scene stays in
  `packageEdit.document`. Incoming changes update that scene through `store.applyRemote`.
  The bridge sends package edits and keeps the preview local. Opening or closing the
  Part Editor restores the room's scene without committing another editor's drag.
  Part previews are private.
- **Part deletion.** Deleting an edited built-in that is still in use restores the app's version.
  If one editor places a part while another deletes it, the client that placed it
  republishes its definition. This keeps every placed part usable (`applyRemotePackages`).
- **Controller settings.** The program sink in `bridge.ts` writes the controller table or
  scan time only when it changes locally. An unrelated tag rename must preserve fields
  this client cannot decode and must keep a fractional scan time such as 2.5 ms intact.
- **Build compatibility.** The room stores the newest editor build in `meta.build`, using the
  source commit time. An older client switches to view-only and offers to reload. This
  prevents older clients from dropping unknown fields or parts. A mounted ST editor
  binds directly to `Y.Text` and checks its read-only setting at mount.
  The build requirement survives a disconnect, so a rollback can leave a room view-only
  until a sufficiently new build is available. Use a local server for development.
  See `ROOM_BUILD_META`, `checkBuild` and `stopWriting`.
- **Part code.** Both viewers and editors receive OIP Script and JavaScript parts.
  The editor validates packages in `packageFromMap` and skips invalid ones.
  JavaScript runs in SES compartments. If the [sandbox](part-sandbox.md#rooms)
  cannot start, the editor refuses to open the room. See `roomParts.test.ts` and
  [the sandbox check](../e2e/verify-collab-code-trust.mjs).
- **Presence (ephemeral, not persisted):** cursors, selections, live drag poses, pilot-mode
  avatars, "running a preview" state, and the behavior-editor soft lock.
- **Simulation state.** Each editor can run the shared scene independently. Followers
  receive poses and PLC values through [live share](live-share.md). These messages
  never enter the project document.

  A spawned box can enter the store when someone selects or moves it. The bridge
  filters run-owned cargo out of outgoing edits and restores it after incoming scene
  updates (`authoredCargoView` and `withRunLocalCargo`). Existing boxes keep their
  authored poses in the document. **Stop** restores those poses. Edits to box settings,
  parent groups and conveyors still propagate during a run. See [Document and run](document-and-run.md).

## Running the server locally

```sh
cd server
npm ci
npm start            # listens on :1234, persists to server/collab.sqlite
```

Run `npm run dev` from the repository root in a second terminal. The dev editor
defaults to `ws://localhost:1234`. Share a sample project and open the copied link in
another browser profile. After ten seconds offline, the people menu identifies the
unreachable server and offers **Retry**. See [PresenceStack](../src/editor/components/PresenceStack.tsx).

## Configuration

The [server selector](../src/collab/collabServer.ts) uses the first available value.

1. The room link's `server` parameter.
2. **Settings > Collaboration > Live editing > Collaboration server** on this device.
3. The build's `VITE_COLLAB_URL` (see [.env.example](../.env.example)).
4. The production default `wss://collab.openindustryproject.org` or the development
   default `ws://localhost:1234`.

Check the server named in an invitation before sharing a project. See
[self-hosting](live-share.md#self-hosting) for how the address travels with a link.

## Deploying the server

Run a single Node process behind a public `wss://` endpoint. Yjs documents live
in process memory. Use a persistent local disk for SQLite and the part assets.
The server defaults to `HOST=127.0.0.1`, `PORT=1234` and `DB_PATH=collab.sqlite`.

The [deployment guide](../server/DEPLOY.md) covers the Azure VM and Caddy setup,
size limits, room expiry, snapshots, the optional systemd backup timer and health checks.
