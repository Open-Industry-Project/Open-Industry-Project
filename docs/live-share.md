# Live share and Watch only

Anyone with access to a shared project can follow an editor's run in a browser. The desktop editor
can also use **Watch only** to read values from a connected PLC without writing to it.

**Check what you are sharing before you send a link.** Followers can see live PLC values, including
signals from external controllers. Those values can reveal production counts, timing and equipment
state beyond what the program text shows. Your personal Watch list does not limit what is streamed.

## What a viewer sees, and what it runs

[The viewer](../src/editor/controller/liveView.ts) renders streamed frames without running a local
simulation, PLC program or part behavior. The editor store remains stopped. Following a run leaves
the document unchanged. The viewer's Watch panel, annotations and Inspector read the streamed
values through `plcWatch`.

The avatars beside **Share** show who is in the project. A ring marks each person running a simulation.
Click the avatars to see who is running or watching, change your display name or choose **Watch**.
Anyone can be watched, running or not, and is not asked first. Between runs a watcher follows their view.
The owner sees the local project name. Visitors see the shared name (`PROJECT_NAME_META` in
collab/schema.ts), or “Shared project” if none is set.

## Watching

The [follow rules](../src/editor/live/followTarget.ts) apply in order.

1. During your own run, you see only that run.
2. If you selected **Watch**, you follow that person until you cancel. While they are not running, you
   follow their view, and their next run shows as it starts.
3. An active owner spotlight applies unless you dismissed it.
4. A view link follows the owner, even between runs. If the owner leaves, it follows a run only
   when exactly one is active.
5. Editors otherwise choose whom to watch from the people list or the indicator beside **Play**.

The indicator names the person you follow. Use **×** to stop following a manual selection or spotlight.
**Run my own copy** starts a simulation on your device. **Stop** returns to following.
Editors can continue editing the shared project as they watch. Changes can affect the running simulation.
The person watched sees the audience count beside **Play**, running or not, derived from `watching` in
collab/session.ts.

### Spotlight

While someone else is in the project, running or not, the owner can select **Spotlight** beside Play, **Spotlight me** in the
people list or **Spotlight Me** in the command palette. Eligible viewers see the owner's name and a
spotlight indicator. A viewer dragging a part switches after releasing it. **×** dismisses the current
spotlight. **Stop** beside Play, or **Stop spotlight** in the people list, ends it for everyone, as does
the owner leaving. Starting a spotlight stops the owner watching anyone else.

The [server](../server/roomOwners.mjs) checks the owner token because all editors share the edit secret.

### Following a view

The [live camera](../src/editor/controller/liveCamera.ts) interpolates between the presenter's camera
poses, published ten times a second while someone is watching. Orbit, pan or zoom to control your
own camera while continuing to watch the run. Choose **Follow view** to rejoin. Following a different
person or a new spotlight also restores the shared view. When the following ends, the camera returns to where it
was before, unless you moved it yourself.

Two people cannot follow each other's view: **Watch** is disabled for someone already watching you. If a circle
forms anyway, such as when a run stops, everyone in it keeps their own camera.

Pilot mode and VR keep control of the viewer's camera. A presenter walking in pilot mode shares
the direction they are looking (`lookPose` in render/api.ts), since the orbit target stays behind. In third person viewers
see the presenter's figure from the same camera. In first person it is left out, so it does not block the view.

### The view a link opens on

A copied link carries the camera it was copied at (`cam`, [controller/linkCamera.ts](../src/editor/controller/linkCamera.ts)):
position, look point, and whether it is orthographic. A visitor opens on it, over a camera remembered from an earlier
visit to the room. It is read once, filed as the visitor's camera for the room, and taken off the address, so a reload
reopens where the visitor left off. It is never in the room's document. A link copied from part focus carries none.
Following still applies after it: a view link with the owner present eases to the owner's live view.

### PLC values: Watch and displays

The Watch panel ([components/plc/WatchPanel.tsx](../src/editor/components/plc/WatchPanel.tsx)) watches whichever
controller runs: the program here, a PLC outside the app, or the run a tab follows. Its values are one image
(`plcWatch`): the program's own variables, joined by what the links to outside PLCs carry under the scene's tag names,
both what the parts send and what the PLC drives back ([controller/plcLinks.ts](../src/editor/controller/plcLinks.ts)
`plcImage`). The same image feeds a note's counter, and it travels with a shared run, so a follower's Watch and notes read
the runner's values, an outside PLC's included. Only a program running here is written or forced from Watch: an outside
PLC runs real equipment, and a followed run is someone else's. With an outside PLC set up, the empty list offers Add all
wired tags, each with the type its part's field declares.

Watch is each person's own list, kept in their browser. What displays list beside the scene is the presenter's, one
list for the project (`SceneJSON.display`, [core/scene/sceneDisplay.ts](../src/core/scene/sceneDisplay.ts)): saved,
undoable, and in a shared project carried in the room's `meta` (`DISPLAY_META`). It is chosen where it shows: Share >
For a display > Preview and edit opens one's own Present with the values panel open for editing
([components/PresentValues.tsx](../src/editor/components/PresentValues.tsx)): a search over the tags wired to parts, the
program's variables and an outside PLC's tags, a cross to take a value off, and a row dragged to reorder, each one undo
step ([program/displayValues.ts](../src/editor/program/displayValues.ts)). A right-click Show on displays on a Watch row
or a variable in the PLC panel hands one value over. Present lists the values live, from the image of the run it shows,
each with its type.

### Presenting

View > Present shows only the scene, for a projector or a display
([components/PresentOverlay.tsx](../src/editor/components/PresentOverlay.tsx)): no toolbar, docks, viewport toolbar,
orbit gizmo, other people's cursors or the editor's own overlays (the stats panel, Follow's badge, hints), and the
browser goes fullscreen. Loading progress still shows. Notes and their counters stay, being part of the
design. A chip says whose run and view are shown, and a bar at the top has Exit; both fade when the mouse is still.
Escape, or leaving fullscreen, ends it.

Share > Can view > For a display copies the same view link with `&present=1`, which opens straight into Present, locked
(main.tsx): no bar, and the way out is the browser's own. A visitor may move the camera (orbit, pan, zoom, and right-drag
flight, whose keys pass only while flying) but not act on the design: no selecting, no Use, no menus, no other key (one
listener added before the app mounts stops them). Once moved, a button goes back to the followed view, and the screen
goes back by itself after half a minute untouched. The cursor hides while the mouse is still. The chip says whose view it
is, "Watching Lynx", run or not, since between runs a display still shows that person's view live. A browser goes fullscreen only on a click, so an unattended screen runs the browser in kiosk mode
(Chrome: `--kiosk <link>`). A display is a view link, so it follows the owner's run and view, spotlight included. It is
not a third access level: anyone with it has what Can view gives.

## Sharing

In **Share**, choose **Can edit** to allow changes, **Can view** to watch or **For a display** to open
the view link locked in Present. Sharing a solo project creates a room from the current document.
The editor stays read-only until the room has synced so that initial synchronization cannot overwrite
edits. [Room entry](../src/editor/roomEntry.ts) normally happens in place. Clients that cannot join
in place reload into the room.

### Sharing a project

The [owner's project](../src/editor/project/sharedProject.ts) keeps its name and position in the
Projects list. A people icon marks it as shared.

- Editors work in the room. While the owner has the project open, their browser copies changes to
  the saved project, including edits by collaborators. `projectNow` merges the shared scene, program
  and parts with local data such as tests. Desktop folder sync writes the same merge.
- Tests belong to the owner. The owner's tab can run, add and remove them (`startWriteBack`,
  `saveProjectTest`). Collaborators do not receive these tests.
- Opening another project, a new one, or an imported file leaves the shared project, in the browser and on the desktop
  alike. Its room stays open for the others.
- Opening the project again, from the Projects list or by opening the app, opens it in its room (main.tsx
  `roomToOpen`). If the server has lost the room, the owner seeds it again from the project.
- **Stop sharing** (the popover, or File > Stop Sharing This Project) makes the project the user's alone again: it is
  already up to date, the room is closed, so the links handed out stop working, and the tab opens the project solo.
  Anyone still in the room is sent back to the app and told it was closed; a link opened later is refused, and a copy
  of the room a browser had cached is dropped rather than shown.
- On the desktop, a shared project's folder keeps following it, from the room
  ([projectFolderSync.ts](../src/editor/project/projectFolderSync.ts)): git, backups and agents see every change. It
  is one way while shared. A change made to the folder meanwhile is not loaded, because a load replaces the project
  under the room rather than editing it: the sync waits, moving nothing in either direction, and a banner lists the
  files and offers two ways out. Stop sharing, and the sync takes the change, or asks about it, as it always does. Or
  overwrite them with the shared version (`overwriteHeldFolderChanges`), which asks with the list of files that would
  be lost, and the folder follows the room again. A file the folder added that the project does not have is left in
  place. One the project deleted is deleted from the folder too.

Which projects are shared, and with which room, is this browser's record (`oip-web/shared-projects`). Closing a room
cannot rest on the edit secret, since every editor holds it, so the browser that shares a project mints an owner token,
registers it with the room on every connection, and closes the room with it ([server/roomOwners.mjs](../server/roomOwners.mjs):
the server keeps only its hash, deletes a closed room and refuses it from then on). The registration names the owner
tab's presence id, so the server can tell everyone who the owner is (`o` below), for the spotlight and a view link's
default. Someone who joins with the edit link
edits the owner's project but cannot close it; to have a project of their own they make a copy (File > Make a Copy).
The demo, shared, stays the current demo until someone edits it (collab/demoRoom.ts), so it is not written back into a
project, but it is owned like any share: whoever shared it can stop sharing it, which closes it and takes them back to the
demo on their own, and nobody else can claim it. Until then, opening the demo again in that browser opens its room, as
opening a shared project does (main.tsx `roomToOpen`), so the sharer can always get back to it to stop sharing.

A room nobody has claimed (one from before owner tokens) is claimed by the first writer that asks. The app only asks for a project of the user's own, but a writer could ask by hand. Where the server cannot close
a room (one claimed by someone else, or an older server), Stop sharing says the links would still open it and asks
before going on.

Both kinds of link can watch a run. An editor's changes are document edits, and a running sim takes live edits, so they
show in the run: a class can build a line together and watch it react. To keep an audience to watching, give it only
the view link.

## The stream

[core/live/liveFrameWire.ts](../src/core/live/liveFrameWire.ts) encodes the sim worker's frame (`BoxFrame`) as compact
binary. A worker frame is about 330 KB as JSON on the demo, but only 15 to 20 of its 1,100 bodies move in a frame. So
each message carries only what changed since the previous one:

- bodies added, changed or gone, each with its size, colour, kind and owning part sent once
- the poses that moved, with position rounded to 0.1 mm and rotation as the smallest three quaternion components in
  16 bits, sent when a body moved more than 0.5 mm
- per-part records (joints, lamps, displays, tags, belt speeds, mobile bases) whose value changed
- dressings as patches, and each cargo shape once

Measured on the demo with the line running: 0.8 KB a frame on average, 16 KB/s per viewer at 20 Hz, and a worst position error of 0.44 mm. A snapshot for a late joiner is about 150 KB.

A runner sends 20 frames a second, and only while someone follows its run, plus 10 s after the last one leaves so
someone who looks away and back starts at once ([collab/liveShare.ts](../src/collab/liveShare.ts)). A snapshot goes out
only when the server asks for one. While more than 32 KB is still queued on the socket, a frame is skipped and the next
carries every change since: on a slow upload a follower gets fewer frames instead of falling further behind.

A message over 256 KB is deflated before it is sent, since most of a large program's message is repeated variable
names. The server drops a connection that sends a delta over 1 MB or a snapshot over 8 MB, so the runner checks both
after compressing. A delta over the limit, such as the first frame of a large line, is replaced by a snapshot. A run
whose snapshot is over the limit is not sent, and its runner is told so. A tab the server does drop from the room
closes its connection and joins again ([collab/roomRejoin.ts](../src/collab/roomRejoin.ts)).

A follower
plays about 0.12 s behind the newest frame and blends the two either side of its play time
([core/live/livePlayback.ts](../src/core/live/livePlayback.ts)). Its play clock runs at the runner's rate, so a
fast-forwarded run plays fast and a paused one holds.

## The relay

Messages travel as Hocuspocus stateless strings, `live2|<kind>|<stream>|<body>`, and the collab server sends each run
only to its followers ([server/liveRelay.mjs](../server/liveRelay.mjs)). They never enter the room's document.

| Kind | Sent by | The server |
|---|---|---|
| `a` announce | a runner, as its run starts (its stream id is in its presence, `stream`) | registers the run |
| `f` / `u` follow, unfollow | anyone | adds or drops the follower, tells the runner the count (`w`), asks it for a snapshot (`q`) when it has none current |
| `s` snapshot | a runner, when asked | sends it to followers waiting for one, keeps it for later ones |
| `d` delta | a runner, 20 a second while followed | sends it to the run's followers, and keeps it after the snapshot |
| `e` end | a runner, at Stop | tells the followers and drops the run |
| `r` resync | a follower that missed a delta | answers that follower alone with the snapshot and the deltas after it |
| `o` owner | the server, on joining and on a change | who owns the room (a presence id) and whether the spotlight is on |

A kept snapshot is current only while deltas keep coming; a runner that went quiet is asked for a fresh one. A snapshot
request goes to a runner at most every 2 s, so following and unfollowing cannot make it upload, and the
runner is asked for a new one once the deltas after the snapshot pass both 1 MB and the snapshot's own size, which
keeps a joiner's catch-up small without spending a large line's upload on snapshots. Only a connection holding
the edit secret may run (`a`, `s`, `d`, `e`); a view-only one may follow and ask to be caught up. BroadcastStateless
stays refused, because it would let any viewer relay text to everyone in the room. A runner that disconnects ends its
run for its followers, and after a reconnect, which the server sees as a new connection, the tab announces its run and
follows again, and the owner registers again.

Deploy a server that understands `live2` before deploying a client that sends it. An older server may
close the connection on unknown messages. Clients using `live1` can still edit on the current server
but must reload with a compatible build to stream or watch.

## Watch only

A controller set to Watch only (Controller Properties, or the named controller's settings) reads every tag from its
PLC, including the ones parts write, and writes nothing to it. It is a project setting (`ScenePlc.watch`), saved with
the scene and undone like any edit.

Every point of the link becomes "read from the PLC" ([links/externalPlc.ts](../src/editor/links/externalPlc.ts)
`watchedPoints`). A sensor's tag is then driven by the PLC, so a part that shows what drives its tag shows the real
value. The first-party photo eye, push button, light curtain and safety gate do this: while `ctx.tagDriven(tag)` holds
they show `ctx.readTag(tag)` and not what they sense. A custom part can follow the same pattern.

The [native desktop](native-services.md) supports Watch only over S7 and SLMP.
Modbus serve mode supplies inputs to the PLC. Modbus poll mode reads only input registers.
A controller configured for Watch only over Modbus stays disconnected and the PLC panel explains why.

**Without Watch only, the link writes simulated sensor values to the PLC. Never use a write-enabled
link with a PLC controlling real equipment.**

## Self-hosting

A room lives on one collab server. The server a tab uses is, in order:

1. the one its room link names (`&server=wss://...`)
2. this computer's choice (Settings > Collaboration > Live editing > Collaboration server)
3. the build's default

If the server differs from the build default, copied links include its address. A visitor can load the app
from the public site while the browser connects to the team's server for the shared project.
Check the server named in the notice before joining. Desktop links
(`openindustry://open?room=...&server=...`) also accept `ws://` and `wss://` server addresses.

## Gates

- `e2e/verify-collab-auth.mjs` checks audience counts, delivery to followers, snapshot reuse,
  compatibility with older messages, view-only restrictions, owner authorization for Spotlight and
  [comments from view-only links](comments.md#view-only-links).
- `e2e/verify-shared-project.mjs` checks joining in place, saving edits by multiple people,
  reopening the shared project and invalidating its links after **Stop sharing**.
- Unit coverage includes `src/core/live/*.test.ts`, `src/collab/liveShare.test.ts`,
  `server/liveRelay.test.mjs` and `server/roomOwners.test.mjs`.
  Watch only is covered in `src/editor/links/externalPlc.test.ts` and `src/editor/store/storePlcs.test.ts`.
