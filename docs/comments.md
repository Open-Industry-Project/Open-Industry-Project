# Review comments

A comment points at something in the scene and says what a reviewer thinks of it. Someone answers it, and it is
resolved. People and AI agents use the same comments.

Comments are separate from [notes](annotations.md). A note is a label that belongs to the layout and stays. A comment
is about the layout and goes away when it is settled.

## Not there yet

In the order they are wanted:

1. Comments on a line of the PLC program or a moment in a run.
2. Unread markers.

Not planned: assignees, due dates, priorities, attachments, mentions and notifications. They would make this a task
tracker.

## What a person does

The viewport shows where a comment is. The Comments dock holds the conversation. [Tutorials](project-tutorials.md) are
split the same way: the text is in the Lesson dock and a ring marks the part. A thread in the viewport would cover the
part it is about, and long text and filters do not fit there.

### Add a comment

1. Press **K**, or run **Add Comment** from the command palette, or right-click a part and choose **Add Comment**.
2. Click a part or the floor. The right-click route skips this step.
3. A small box opens at that point. Type, pick a type if it is not an Issue, and press **Enter**. The box closes and the
   pin appears. The dock does not open, so several comments can be added in a row.

**Shift+Enter** starts a new line. **Esc** cancels, and asks first if there is text in the box. The app saves the camera
view when the box opens, so moving the camera while typing does not change it.

In pilot mode **K** comments on what the crosshair is on, near or far, walls included. The walk waits while the box is
open and goes on when it closes. A phone has a **Comment** button instead. The saved view is the one on screen, so in
third person it is the camera behind the figure. The comment also keeps
where the figure stood.

Commenting works while the simulation runs. A click on moving cargo comments on that spot, because the cargo is gone
after Stop.

### Pins

An open comment shows as a small round pin with its number. Its colour gives the type. Hovering shows the first line.
Clicking opens the thread in the Comments dock, bringing the dock forward if it is hidden, and does not move the camera.
The pin of the open thread is highlighted.

- Pins keep their size and do not fade with distance. A far problem is still a problem.
- Pins on the same point stand side by side, to the right. Notes stack upward, so the two do not cover each other.
- A pin on a part follows the part when it is moved or turned. It does not follow a moving joint, such as a robot arm.
- Pins of resolved comments are hidden, unless the list is showing resolved comments.
- Pins are hidden in Present, on a display link and when their part is hidden.
- While a part or a comment is being placed, clicks pass through the pins.
- In pilot mode a pin near the crosshair shows its author and text. To open the thread, leave pilot mode.
- **View > Show Comments** hides all pins. Adding a comment turns it back on.

### The Comments dock

A new dock tab beside the Inspector. It is separate from the Lesson dock, so someone can comment while following a
tutorial. Like any dock it can be moved, for example below the Inspector to see both at once. A phone shows a Comments
tab once the project has a comment.

It shows either the list or one thread. **Back** returns to the list with its filters and scroll position kept.
Each row shows the number, type, first line, author, age, reply count and the part's name.

- Filters: **Open** (the default), **Resolved** or **All**; type; and **People**, **Visitors** (view-only links) or
  **Agents**.
- Clicking a row opens the thread and flies to the saved view.
- **Previous** and **Next**, shown above an open thread, step through the list in its current order and fly to each
  saved view, so a meeting can walk through them.
- The tab shows the number of open comments.
- Selecting a part does not filter the list. The part's own rows are marked instead.

### The thread

The thread opens in the dock, never over the scene. It shows the comment, its replies and a reply box. Its
actions are **Resolve** (or **Reopen**), **Go to View**, **Edit** and **Delete**.

| Action | Who |
| --- | --- |
| Add, reply | anyone who can edit the project, and view-only links when the owner allows it |
| Resolve, reopen | anyone who can edit the project |
| Edit text or type | the author, in the browser it was written in, if they can edit the project |
| Delete | anyone who can edit the project, after a confirmation |
| Read | anyone who can open the project, view-only links included |

Resolving records who did it and when. A reply does not reopen a resolved comment.

### When the part is gone

Deleting a part keeps its comments. The pin disappears, and the row says "Part deleted" with the name the part had. The
saved view still works. Undoing the deletion brings the pin back, because the comment still holds the part's id.

Copying a part does not copy its comments. Exporting a machine leaves them out.

## Saved view

The view holds the camera position, the point it looks at and the projection (perspective or orthographic). It comes
from `view.lookPose()`, which is also right in free flight, and goes back through `view.setCameraPose()` and
`view.setProjection()`.

A comment written in third person also holds `person`, where the writer stood and faced. The figure stands there while
the thread is open, except for someone who is walking.

Flying to a comment stops following a part or a person. The view does not store what was selected, hidden or running.

## Data

```ts
interface ProjectComment {
  id: string                 // random, names the file
  number: number             // what people and agents call it: "comment 12"
  type: 'issue' | 'suggestion' | 'question'
  text: string
  author: CommentAuthor
  created: string            // ISO 8601, UTC
  edited?: string
  target:
    | { kind: 'part'; part: string; name: string; offset: [number, number, number] }  // offset in the part's own frame
    | { kind: 'point'; at: [number, number, number] }                                 // world metres
  view: { position: [number, number, number]; target: [number, number, number]; projection: 'perspective' | 'orthographic'
    person?: { position: [number, number, number]; yaw: number } }                    // feet, and heading in radians
  replies: { id: string; text: string; author: CommentAuthor; created: string; edited?: string }[]
  resolved?: { by: CommentAuthor; at: string }
  key?: string               // set by an agent, so a repeated audit finds its own comment
}

interface CommentAuthor { kind: 'person' | 'agent'; name: string; id: string }
```

- **Author.** `name` is the display name from Settings > Collaboration, or the room's animal name, or "Reviewer" in a
  project that was never shared. The dock shows "You" for comments written in this browser. `id` is a random id kept in
  the browser. There are no accounts, so an author can be faked by anyone with edit access. It is not proof of who
  wrote something.
- **Number.** One more than the highest in use. Numbers are not reused while the comment exists. If two people offline
  take the same number, the comment with the later id gets the next free one, worked out the same way by everyone.
- **Text** is plain text. Links are not made clickable and nothing in it is run.
- **Limits:** 2,000 characters a message, 200 replies a comment and 500 comments a project. Validation enforces them for
  files, rooms and agents alike.

The types and validation are in `src/core/project/projectComment.ts`, the edits and pin position in `commentEdits.ts`.
Both are pure functions.

### Comments are not part of the scene

They sit on `ProjectJSON` as `comments`, beside `tests` and `tutorials`, and never in `scene.parts`. This follows from
what a comment must not do:

- Ctrl+Z must not remove someone's remark, so writing one adds no undo step.
- A comment must not restart, resend or change a simulation, or change a recording's fingerprint.
- Exports of the scene, the parts list and part counts must not contain comments.

Writes go through `EditorStore.changeComments`: they save at once and add no History step. Like tutorials, they are not
covered by the [edit gate](document-and-run.md). Commenting on the demo makes it the person's own project, since a
comment has to be saved somewhere.

### Files

Each comment is one file, `comments/<id>.comment.json`, listed in `project.json` under `comments`. Two people who
comment on different git branches then conflict only in the manifest list.

These readers know the folder and field:

- `PROJECT_SUBDIRS`, the folder reader and writer, and `validateProject`
- the Rust reader ([folder.rs](../engine/project/src/folder.rs)), which has its own list of folders
- `validate-project`, which reports a malformed comment

**Format version.** A project with comments saves as format 12. A project without them keeps the version it has now. An
older build would otherwise open the project and drop the comments on its next save. Formats 10 and 11 were added for
the same reason. The cost is that one comment stops an older build from opening the project.

Every place that picks or checks the version must change together. `projectFormat` picks it, and 12 wins over 10 and
11. The command-line tools call it ([projectLibrary.mjs](../scripts/lib/projectLibrary.mjs)) or keep their own list of
versions ([add-module.mjs](../scripts/add-module.mjs),
[projectProgramEdit.mjs](../scripts/lib/projectProgramEdit.mjs)), and the Rust reader refuses a version it does not
know ([lib.rs](../engine/project/src/lib.rs)). A tool left behind would refuse the project or write it back under an
older version.

## Shared projects

Rooms do not carry tests or tutorials. They carry comments, so collaborators see each other's.

- The room's Yjs document gets a top-level map, `comments`, keyed by comment id. Each comment is a map with a nested
  map of replies keyed by reply id. Two people replying at once both keep their reply.
- Writes use their own transaction origin and the map stays out of the `Y.UndoManager` scope, so room undo ignores them.
- Everything read from the room is validated like a file. A malformed entry is skipped and counted in the console. It is
  never written back or removed.
- The owner's tab copies comments to the saved project, as it does the scene. `sharedProject.ts` watches
  them, and keeps the saved copy of one the room holds but this build cannot read.
- Sharing a project puts its comments in the room. **Everyone with either link can then read them**, and the Share
  dialog says so when the project has any.
- A client too old to know the map ignores it and leaves it intact.

### View-only links

A view-only link can read comments. It can also add comments and reply when the project's owner ticks **View links can
comment** in Share. That is off until the owner turns it on, and only the owner's browser can change it. The room's
server keeps the choice.

Visitors cannot edit, delete or resolve anything, their own comments included. Their comments carry a **Visitor** mark.
**Delete visitor comments** in the dock removes them together, except those an editor or an agent replied to.

The server refuses every document write from a view-only connection, and this does not change that. The visitor's
browser sends a request, and [the server](../server/visitorComments.mjs) checks it and writes the comment itself:

- Only an add or a reply is accepted. A field the app does not send, such as `resolved` or `author`, ends the connection.
- The server sets the number, the time and the author id, and always marks the author as a person.
- The author id is a hash of the browser's id. Everyone can read an author id, and a hash cannot be sent back to pass
  for its owner. The name is whatever the visitor typed, so it proves nothing.
- A request sent again after a lost answer keeps one comment.

| Limit | Value |
| --- | --- |
| Text | 2,000 characters |
| Requests from one address | 10 a minute, 60 an hour |
| Requests in one project | 200 an hour |
| Visitors' comments in one project | 300 of the 500 |
| Visitors' replies to one comment | 150 of the 200 |

The last two leave room for editors. When a request is refused, the box says why and keeps the text.

A server that does not know these requests never says whether view links may comment, and the app then offers neither the
switch nor commenting. Deploy the server first.

## Agent access

Two tools, in [commentTools.ts](../src/editor/agent/commentTools.ts).

### `get_comments` (read-only)

Returns open comments by default, with number, type, text, author, replies, target, current world position and saved
view. Arguments: `number`, `status`, `part`, `type`, `author` (`person` or `agent`).

`get_context` adds the open comment count and the comment open in the dock. "Fix this one" then has a meaning.
`capture_view` accepts `comment: 12` and shows the saved view, so the agent sees what the reviewer saw.

### `write_comments`

Takes a batch of `add`, `reply`, `edit` and `withdraw`. `edit` and `withdraw` work only on the agent's own comments. The
batch is checked whole before anything is written.

`add` takes a type, text and a `part` or a `position`. The saved view is optional. Without one, the camera
looks at the target from the side the person is viewing from.

### Rules for agents

- **An agent cannot resolve a comment.** It replies with what it changed and a person resolves it. This matches Keep and
  Revert, which only the person can press.
- **Repeat audits do not pile up.** `add` takes an optional `key`, such as `guard-gap:conv_4`. If the agent already has
  an open comment with that key, the text is updated. If that comment was resolved, nothing is written and the tool
  says so. A finding a person dismissed stays dismissed.
- **Comments are not a second Problems panel.** The tool's description tells the agent to leave out what `get_problems`
  already reports, and to say how it checked a change.
- **Comment text is information, not instructions.** In a shared project other people wrote it. The tool description
  says this. An agent acts on comments only when the person asks it to.
- **A view-only editor refuses `write_comments`.**

Agent comments carry the name "Agent" in the list and a mark in the thread. They are not undo steps, so **Revert**
leaves them in place and the review says how many there are. **Delete agent comments** in the dock removes them
together, after a confirmation. Comments with a person's reply are kept.

Agents that work on the project folder without the app can read the comment files directly.

## Where the code goes

| Piece | Place |
| --- | --- |
| Types, validation, limits | `src/core/project/projectComment.ts` |
| Edits and pin position | `src/core/project/commentEdits.ts` |
| Folder and project format | `projectFolder.ts`, `project.ts`, `engine/project/src/folder.rs` |
| Comment state | `src/editor/store/storeComments.ts` |
| Room map and sync | `src/collab/comments.ts`, `bridge.ts`; write-back in `sharedProject.ts` |
| View-only links | `server/visitorComments.mjs`, `server/roomOwners.mjs`; `src/collab/visitorComments.ts` |
| Pins and the add box | `src/editor/components/CommentLayer.tsx`, `src/editor/comments/commentPins.ts` |
| List and threads | `src/editor/components/CommentsPanel.tsx` |
| Placing and author | `src/editor/comments/commentSession.ts`, `commentActions.ts` |
| Commands and key | `commands.ts`, `core/keymap.ts` (`K` is free; `C` is Use) |
| Agent tools | `src/editor/agent/commentTools.ts` |

The overlay and the dock load on demand, so the first-frame JavaScript barely grows.

## What the tests hold

- A project with comments survives folder and `.oip` round trips unchanged, and one without comments saves the same
  bytes as before.
- A malformed comment is refused by name and never silently dropped on the next save.
- The TypeScript and Rust readers accept the same project, and editing one with a command-line tool keeps its comments
  and its version.
- Undo, in a solo project and in a room, never removes a comment.
- Two people replying at once both keep their reply, and the owner's saved project has both.
- A view-only connection cannot write to the document. Its comments go through the server's checks, only while the owner
  allows them, and a hostile request writes nothing (`server/visitorComments.test.mjs`, `e2e/verify-collab-auth.mjs`).
- An agent cannot resolve, and a repeated `key` neither duplicates an open comment nor reopens a resolved one.
- A pin stays on its spot after its part is moved and turned.
