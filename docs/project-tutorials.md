# Project tutorials

A project tutorial guides someone through a task in that project's scene. A single `.oip` can include
the parts, models, program and lesson steps. The app's built-in first-run tour uses a separate project.

A tutorial file contains data. Each step names a place and a condition from fixed lists. Users perform
the actions and the editor checks the results. A step can frame the camera or scroll a highlighted
panel into view. It cannot run scripts, edit the document or operate the simulation. If a lesson specifies
a starting program, pressing **Start** or **Restart** restores it in one undo step.

## The file

Each tutorial is one JSON file in the project folder, listed by `project.json`:

```
project.json                          "tutorials": ["tutorials/make-a-gripper.tutorial.json"]
tutorials/make-a-gripper.tutorial.json
tutorials/images/finger-joint.png
tutorials/images/close-the-gripper.mp4
```

`tutorials` is optional, and needs no format of its own. The file's name is the tutorial's id
(letters, digits, `.`, `_`, `-`). The id names its saved progress, so renaming the file starts a run over.

```json
{
  "format": 1,
  "title": "Make a gripper",
  "summary": "Open the gripper part and give its finger a joint.",
  "steps": [
    {
      "title": "Open the part",
      "text": "Double-click the gripper in the Scene panel.\n\nIt opens in the Part Editor.",
      "spotlight": "scene",
      "advance": { "when": "partOpened", "part": "course.gripper" }
    },
    {
      "title": "Add a joint",
      "text": "Select the finger, then add a joint to it in the Inspector.",
      "image": "finger-joint.png",
      "spotlight": "inspector",
      "advance": { "when": "jointAdded" }
    },
    {
      "title": "Name its tag",
      "text": "Type **Grip** into the tag field.",
      "spotlight": { "place": "inspector-field", "param": "tag" },
      "advance": { "when": "paramValue", "param": "tag", "equals": "Grip" }
    },
    { "title": "Done", "text": "The gripper has a joint a program can drive." }
  ]
}
```

| Field | |
|---|---|
| `format` | `1`. A file with a higher number is kept as written and listed as needing a newer app. |
| `title` | Shown where the tutorial is offered and in Help. |
| `summary` | Optional. One line under the title. |
| `onOpen` | Optional. What the project does with the tutorial when it opens, once per project in a browser. `"offer"` lists the project's tutorials to start one, and is what a tutorial without the field does. `"start"` starts this one, for a project that is the lesson. It starts only where that writes nothing: with a program open that differs from `start.program`, the tutorial is offered instead. `"quiet"` does neither, and the list is not shown when every tutorial is quiet. The Lesson panel and Help list a tutorial whatever it says. |
| `start` | Optional. `{ "program": "..." }`: the whole program text the tutorial begins from. Start and Restart, which the person presses, put the program back to it as one undo step. A run that is resumed keeps the person's program. |
| `steps` | 1 to 200 steps. |

A step:

| Field | |
|---|---|
| `title`, `text` | Plain text. A blank line starts a paragraph. `**word**` marks something the person types. `[the transfer](part:Right-angle transfer)` makes the phrase a button: the part is marked in the viewport while the pointer is on the phrase. Pressing it keeps the mark for a few seconds and frames the part first if it is out of view. `[centre eye](part:Right-angle transfer#eye_PE_Centre)` marks one node of the part. The part is named by its name or id, and a name no part has marks nothing. A paragraph of Structured Text shows as code. A paragraph whose every line starts with `1.`, `2.` and so on, or with `-`, shows as a list. `{key:action.id}` shows the key bound to an action. |
| `image` | Optional. The name of a file in `tutorials/images/`: `.png`, `.jpg`, `.jpeg`, `.webp` or `.gif`, up to 2 MB. |
| `video` | Optional, in place of `image`. A short clip in the same folder: `.mp4` or `.webm`, up to 8 MB. It shows where a picture would, with its own controls, and plays when the person presses play. A clip is copied through every save as a picture is, so the limit suits seconds of video. H.264 in `.mp4` plays in every browser the app runs in, but not in the [native Windows app](native-desktop.md#limits), where VP9 in `.webm` plays. |
| `spotlight` | Optional. A place to ring. Without one the card sits in the middle of the window. |
| `advance` | Optional. What moves the step on. Without one the step has a Continue button. |
| `actions` | Optional, in place of `advance` and `question`, for a step that asks for several things. A list of 2 to 8, each `{ "text": "Max: **0.1**", "spotlight": ..., "advance": ... }`: one line of text, where the ring is while it is the one to do (the step's own `spotlight` without it), and the condition that shows it is done (needed). They are done in order and shown as a list under the step's text, ticked off one by one. The ring is on the one to do now. One whose condition already holds is passed over. The step moves on after the last. |
| `question` | Optional, in place of `advance`. `{ "choices": ["...", "..."], "answer": 1, "explain": "..." }`: 2 to 6 choices, the right one counted from 0. A wrong pick says so and can be tried again. The right one shows `explain` and a Continue button. |
| `view` | Optional. `{ "parts": ["Right-angle transfer"] }` frames the camera on those placed parts, each by its name or id, when the step comes up. It looks from above, from the first of the four corners (+X+Z, -X+Z, -X-Z, +X-Z) from which the part the step marks is not behind another part, so a step looks the same each time. Inside a building it stays under the roof, so name only the parts the step is about. On the floating card's layout the parts are framed above the card. The person can move the camera afterwards. A name no part has is skipped. |
| `dim` | Optional. `false` leaves the app undimmed, for a step that asks the person to watch the scene. |

A field the format does not have is refused with its name and the step it is in, so a misspelt `advance` does not
quietly become a Continue step. A malformed tutorial refuses the project, as a malformed test does: leaving it out
would delete its file on the next save.

### Places

`play`, `pause`, `stop`, `record`, `replay`, `replay-timeline`, `replay-play`, `replay-speed`, `replay-live`,
`help`, `viewport`, `scene`, `inspector`, `parts`, `plc`, `problems`, `import-part`, `close-part` (the
Scene button that closes the Part Editor), and eight that take a name. A panel that is behind another one in its dock has its tab ringed, so the person can bring it forward.

| | |
|---|---|
| `{ "place": "parts-tab", "tab": "Equipment" }` | a tab of the Parts catalog |
| `{ "place": "part-card", "part": "oip.box" }` | a part's card in the catalog, by its id |
| `{ "place": "part-edit", "part": "user.gripper" }` | the pencil on a part's card, which opens the part in the Part Editor. The pencil is drawn only while the pointer is on the card, and the ring is where it shows |
| `{ "place": "import-choice", "choice": "product" }` | one choice of the Import part menu: `files`, `folder`, `model`, `product`, `robot-file` or `robot`. While the menu is shut the Import part button is ringed, and the ring moves to the choice when the menu opens |
| `{ "place": "inspector-field", "param": "runTag" }` | a field of the Inspector, by the parameter's key |
| `{ "place": "inspector-control", "control": "add-joint" }` | a control of the Inspector that is not a parameter's field, from a fixed list: `node-offset`, `split-pieces`, `add-joint`, `joint-type`, `joint-axis` (the three Axis fields), `joint-min`, `joint-max`, `test-motion`, `plc-control` (a joint's), `stroke-time`, `add-grip-area`, `grip-size`, `grip-centre`, `grip-takes`, `grip-takes-part`, `grip-plc-control`, `add-magazine`, `magazine-product`, `magazine-amount`, `magazine-out`, `magazine-travel`, `magazine-fit`, `magazine-test`, `magazine-plc-control`, and `assembly` (a part's Assembly section). It is there only while its node or part is selected |
| `{ "place": "program-text", "text": "Edge(CLK := Eye)" }` | the first line of the program in the PLC panel that holds this text. Spaces do not matter, and a live value shown inside the line is skipped. When the step comes up the program is scrolled to the line, once. After that the person scrolls where they like, and a line scrolled out of sight is not ringed, with nothing ringed in its place. With the PLC panel behind another one, its tab is ringed. Nothing is ringed while the person is typing in the editor either, so the ring does not move with each line they add. |
| `{ "place": "placed-part", "name": "Right-angle transfer" }` | a part placed in the scene, by its name or id. A pulsing ring sits on it in the viewport, captioned with the part's name, and follows the camera. With the part out of view, an arrow at the viewport's edge points towards it. A name no part has marks nothing. Two more fields are optional: `"node": "eye_PE_Centre"` moves the ring onto one named node of the part, such as a sensor or a lift, and `"label": "Centre eye"` is the caption in place of the part's name. A node the part does not have leaves the ring on the part. |

A place inside a panel that is behind another one leads there: the ring is on the panel's tab until it is in front.
A part's card whose category is not the one shown has that category's tab ringed. A part an earlier step of the same tutorial imports is found when its step comes up. This holds for `import-part`,
`import-choice`, `parts-tab`, `part-card`, `part-edit`, `close-part` (the Scene panel's tab), `inspector-field` and `inspector-control`. Any other place that is not on screen (a section
that is folded, a control of a node that is not selected) rings nothing, and the card sits in the middle. The step's
text should say how to get there. A ring round something longer than the panel it scrolls in, such as a whole
section of the Inspector, is cut to that panel. A place that is in its panel but scrolled out of sight, such as a
card on the catalog's second row, is scrolled into view once when the step comes up. Scrolling a panel is the one
thing a ring does to the window: it changes neither the project nor the run.

### Conditions

| `when` | Passes when | Takes |
|---|---|---|
| `running` | the simulation is running and not paused | |
| `stopped` | the simulation is stopped | |
| `replayOpen` | the timeline is open with recorded samples | |
| `replayAt` | the learner is previewing a recorded moment | `time` or `event`, optional `tolerance`. An event also accepts `occurrence` and `offset` |
| `replayLive` | the learner has left a preview observed during this step in the same run | |
| `paused` | the simulation is running and paused | |
| `partPlaced` | a part was placed since the step came up | `part` (a part id) |
| `partSelected` | one part is selected | `part`, `name` (the placed part's name) |
| `partOpened` | a part is open in the Part Editor | `part` |
| `partClosed` | the Part Editor is closed | |
| `nodeSelected` | a node of the open part is selected | `node` (its name) |
| `jointAdded` | the open part gained a joint since the step came up | |
| `jointValue` | the joint of a node of the open part is set as given. Every field given must hold | `node` (needed), `type` (`prismatic`, `revolute`), `axis` (`[x, y, z]`, a direction: its length is not compared), `min`, `max` (as the Inspector shows them: metres, or degrees for a joint that turns), `control` (`none`, `twoPositions`, `spin`, `position`), `time` (Stroke time or Travel time, seconds) |
| `magazineValue` | the magazine of a node of the open part is set as given | `node` (needed: the magazine node, `magazine` for the first one added), `part` (the id of the stored product), `amount`, `pitch` and `travel` (metres), `out` (`down`, `xPlus`, `xMinus`, `zPlus`, `zMinus`), `offset` (the node's Offset, `[x, y, z]` in metres), `control` (its PLC control: `none`, `tag`) |
| `gripValue` | the grip area of a node of the open part is set as given | `node` (needed), `offset` (the node's Offset, `[x, y, z]`), `size`, `centre` (`[x, y, z]` in metres, of a box area), `takes` (`any`, or `part` for one part held in place), `part` (the id of the one part it takes), `control` (its PLC control: `none`, `grip`) |
| `modelImported` | the project's parts gained a model since the step came up | |
| `tagValue` | the running program's tag holds a value | `tag`, `equals` (both needed), `times` |
| `markValue` | during a run, a placed product carries a mark with a value. An assembly's base is marked with each of its places by name while a piece is in it, and with `assembled` once all are | `mark` (needed), `equals` (TRUE without it), `part` (placed copies of one part id), `name` (one placed part) |
| `paramValue` | a parameter of the selected part is set, read as the Inspector shows it: the copy's own value, else the default its part gives it | `param` (needed), `equals`, `part` (any placed copy of it) |
| `problemsClear` | the Problems panel shows no errors and no warnings | |
| `testsPassed` | the project's tests were run since the step came up and passed | `test` (one test's name; without it, all of them) |
| `tagSequence` | the running program's tags each came to hold a value, in order, since the step came up | `tags` (2 to 10 names, needed), `equals` (TRUE without it) |
| `programCompiles` | the program in the PLC panel compiles | |
| `programUses` | the program compiles and names a variable, keyword or block type such as `TON` in code. Strings, comments and pragmas do not count | `name` (needed) |

A field that holds one word of a fixed list (`type`, `takes`, `out`, a `control`) is checked against the list when the
file is read. A word outside it refuses the tutorial, since its step could never move on.

The three counting conditions compare against the moment the step came up, so a scene that already holds a box does
not pass "place a box".

`tagValue` and `tagSequence` read a tag as the rest of the editor does: in any case, and by its bare name when the
controller runs one program instance, so `OutCount` reads `Main.OutCount`.

Three conditions check an outcome, where the others check an action:

- `tagValue` with `times` passes when the tag came to hold the value that many times since the step came up, so
  one divert is not taken for a working line. The overlay reads the value several times a second, and a value held
  for less than that can be missed.
- `problemsClear` reads the report the Problems panel last worked out, and only if it is for the parts and the
  program as they are now. The panel works one out while it is open, so the step's text should send the person
  there.
- While a step waits, the panel says what for under the step's text: the tag and the value it holds now, that the
  program does not compile, or that the test ran and did not pass, with the check that failed.
- `testsPassed` reads the results of Simulation > Run Project Tests. The step shows that command as a button. The
  person presses it, and the step passes on the result. A test kept in the project is how a lesson states what "working" means.
- `running`, `stopped` and `paused` show Run, Stop and Pause as a button the same way. While the run is paused,
  `running` waits for the person to carry on with Play.

### Reviewing a drop

These steps use the learner's recording. Start with a run that has a dropped box in Events.
The ring points to the recording menu when the timeline controls are hidden.

```json
[
  { "title": "Open Replay", "text": "Open the timeline.", "spotlight": "replay", "advance": { "when": "replayOpen" } },
  { "title": "Before the drop", "text": "Move the slider to one second before the first drop. Where is the box?", "spotlight": "replay-timeline", "advance": { "when": "replayAt", "event": "dropped", "offset": -1 } },
  { "title": "Return to the line", "text": "Choose Live to leave replay. The line stays paused.", "spotlight": "replay-live", "advance": { "when": "replayLive" } }
]
```

Use `time` for absolute simulation seconds. For an event, choose `inside`, `through`, `dropped`, `lost`, `tipped`,
`flicker`, `stalled` or `failed`. Occurrences count from 1 in visible event log order. The default is the first
match with zero offset. A negative offset moves earlier. Times, offsets and tolerance are in seconds.
The default tolerance is 0.15 seconds. A missing event or an expired target leaves the step waiting.
Returning to Live or exiting a stopped replay counts only after the step has seen a preview.

## A programming lesson

A lesson that teaches control logic is the same file, used this way:

- `start.program` is the skeleton the student begins from: the declarations and whatever part of the logic the lesson
  gives away.
- A step that explains a line rings it with `program-text`. A paragraph of a step's text whose every line is Structured
  Text shows as code. A sentence that quotes a statement stays a sentence.
- A step that asks the student to write something states the task: what the program has to do, and the names the later
  steps and the test read. It shows a new block or statement on a different example, not the answer to copy. It has a
  Continue button, and the next step checks it:
  `programCompiles`, `programUses`, or the program's behaviour with `tagValue` and `tagSequence` once the line runs.
- A step that asks for several things with one ring leaves the ring on the first while the student is at the third. Give it `actions`, or make it several steps.
- A `question` checks an idea before the student relies on it.
- The last gated step is `testsPassed`, naming a test kept in the project. The test is the lesson's statement of what
  a working program does, and it is the same test `npm run test-project` runs.
- Restart in the Lesson panel returns to the first step and puts `start.program` back. Undo brings the student's
  program back.

A lesson is written as a file, by hand or by an agent. The agent tools `list_tutorials` and
`manage_tutorial` ([agent-tools.md](agent-tools.md)) read, save and delete one in the open project. `list_tutorials` returns
the format's two lists, and `manage_tutorial` (`action: "save"`) answers with warnings for a part, parameter, tag or test a step names
that the project does not have, in its fields or in a phrase of its text.

## Walkthroughs

A person can ask an AI agent connected to the app how part of the project works: what a rung of the program does,
or how a line sorts a box. The agent answers with `show_walkthrough` ([agent-tools.md](agent-tools.md)), which takes
a title and steps in this format, and the app shows them in the Lesson panel. Each step rings what it explains: a
line of the program with `program-text`, a part or one of its nodes with `placed-part`, a field or a panel.

A walkthrough is the same run as a project's tutorial, with these differences:

- It may operate the run, which a tutorial file never does. A step with `run: "play"`, `"pause"` or `"stop"` puts the
  run that way when the person presses the step before's button, and that button says so ("Continue and play"). So
  the preceding step has no `advance`, `actions` or `question`, and the first step has no `run`.
  A walkthrough never edits the document.
- The same button can open replay, seek or exit using a replay condition as `run`. For example,
  `"run": {"when":"replayAt","event":"dropped","offset":-1}` pauses the run and shows the second before the
  first drop. If the moment is unavailable, the learner can retry or skip.
- `manage_tutorial` (`action: "save"`) keeps the same steps as a lesson by turning each `run` into a wait on the step before: `running`,
  `paused` or `stopped`, or the corresponding replay condition. The learner operates the controls.
- A step that waits has a Skip button, since a walkthrough explains and never holds the person. So a step can wait
  for a moment in the run, such as a load leaving the deck, and the person can still move on before it comes.

- The project does not keep it. It is not saved, offered or listed, it is not resumed after a reload, and it carries
  no `start.program`, picture or clip. It writes nothing, so it also runs in a view-only editor.
- The Lesson panel shows it in a project that has no tutorials, and leaves again when it ends. In the narrow layout
  (a phone, or a desktop window under 820 px wide), which has no docks, it shows on the floating card at the foot
  of the viewport, above the panel bar. The app's tour and a project's tutorials do not run in that layout.
- It never dims the app, since it explains what is on screen.
- A new walkthrough replaces the one showing. The agent cannot start one over the app's tour or a project's tutorial
  that is running.
- `get_context` returns `walkthrough`: the step the person is on and what it waits for, or whether they finished it
  or closed it, and on which step.

The holder is [tutorial/walkthrough.ts](../src/editor/tutorial/walkthrough.ts), and the tour overlay runs it under the
id `~walkthrough`, which no tutorial file can have.

## In the app

- Open **Help > Project Tutorials…** or use the command palette. By default, the app offers tutorials
  once per project in a browser. `onOpen` can change this. Reloading resumes the current step.
- The [Lesson panel](../src/editor/components/LessonPanel.tsx) docks under the Inspector by default.
  Resize it, move it to another slot or fold it. The list marks completed steps. Use the arrows to
  revisit steps or continue when the step requires only **Continue**.
- Starting a lesson brings the panel forward. If you hide it, the
  [tutorial overlay](../src/editor/components/TutorialOverlay.tsx) shows the current step on a card.
  Click a picture to enlarge it. Click again or press Escape to close it.
- To write a lesson, use **New Tutorial…** in the Lesson panel, the File menu (Project in a
  browser) or the command palette. In a folder project, choose **Create** to save a four-step
  example. Edit the JSON file in the project folder. Changes appear at the next folder sync.
- **Copy prompt** puts the format, an example, scene details, PLC tags, program text and test names
  on the clipboard. Review these details before sharing the prompt with an assistant. Paste the
  result or drop a `.json` file into the [dialog](../src/editor/components/AddToProjectDialog.tsx).
  It validates the lesson like `manage_tutorial` (`action: "save"`) and rejects references to media missing from the project.
- Use the bin beside a tutorial to remove it after confirmation. Saving or removing tutorials
  adds no undo step.
- A room carries no tutorials, as it carries no tests. The owner's project keeps them.

## In the code

- [core/project/projectTutorial.ts](../src/core/project/projectTutorial.ts): the format and its validation, and the
  two lists (`TUTORIAL_PLACES`, `TUTORIAL_CONDITIONS`). `ProjectJSON.tutorials` holds the tutorials, and
  `tutorialImages` the pictures as base64. The folder codec writes them as files
  ([projectFolder.ts](../src/core/project/projectFolder.ts)).
- [editor/tutorial/projectSteps.ts](../src/editor/tutorial/projectSteps.ts): what each place is on screen
  (`PLACE_SELECTORS`) and how each condition is tested (`gateOf`). A new place or condition is an entry in the core
  list and one here. `projectSteps.test.ts` fails when a name has no meaning.
- [editor/tutorial/session.ts](../src/editor/tutorial/session.ts): the remembered run and the once-per-project offer.
- [editor/tutorial/observed.ts](../src/editor/tutorial/observed.ts): what `problemsClear` and `testsPassed` read.
  The Problems panel and the tests dialog note what they show there.
- [editor/tutorial/lessonView.ts](../src/editor/tutorial/lessonView.ts): the run as the overlay publishes it for
  the Lesson panel, and whether a panel is on screen to show it.
- [editor/tutorial/lessonCode.ts](../src/editor/tutorial/lessonCode.ts): `projectSteps.ts` and the Lesson panel are
  fetched only for a project that has a tutorial, as one unit. Nothing the first frame waits for may import either
  of them. A run that starts or resumes before they have come keeps its place and shows no step until they do.
- [editor/project/addToProjectText.ts](../src/editor/project/addToProjectText.ts): the starter tutorial, the
  reading of a pasted tutorial or test, and the two prompts. It is fetched with the dialog
  ([AddToProjectHost.tsx](../src/editor/components/AddToProjectHost.tsx)).
- [editor/App.tsx](../src/editor/App.tsx) `hideDockPanel`: the Lesson panel is kept in the stored layout and left
  out of the one that is drawn until the project has a tutorial.

A picture or a clip is checked to be the type its name says before it is kept, and SVG is not accepted. A clip is shown from the project's own bytes: a tutorial cannot name a file or a player anywhere else. A step's place
argument reaches the page only inside a quoted attribute selector.

Gated by `projectTutorial.test.ts` and `projectSteps.test.ts`.
