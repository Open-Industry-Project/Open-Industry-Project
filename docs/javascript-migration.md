# Moving a JavaScript part to OIP Script

Use [OIP Script](part-authoring-guide.md#oip-script) for all new parts. The
JavaScript SDK (`definePart`, `PartContext`, `GeometryBuilder` and `part.js`) is
**frozen** at Part SDK level 63. No new JavaScript APIs will be added, and
Community library submissions require OIP Script. The agent tools and `check-part` refuse a
new JavaScript part (`check-part --existing-js` checks one you already have).

**Support for JavaScript parts ends on February 1, 2027.** Until then existing JavaScript parts
still load and run in compatibility mode, so convert them before that date.

Opening a project replaces its [unedited catalog parts](part-sources.md#catalog-parts-saved-as-javascript) and converts
its unedited imported robots, so only parts you wrote or edited need converting.

One **placed** JavaScript part puts the whole run in compatibility mode, even if
it only declares components. Unused library entries have no effect. In this
mode JavaScript coordinates the simulation and the Rust interpreter still
executes OIP Script logic through WebAssembly.

Choose **View affected parts** in the compatibility notice to see which
definitions use JavaScript. Select a definition to highlight all its placements.
After dismissing the notice, click **Compatibility** in the statistics overlay
to reopen the list when JavaScript is the reason for this mode.

## Switch one definition at a time

1. Stop the simulation and save a copy of the project. Record how the part
   responds to startup, a normal cycle and a reset. Each placement of the
   definition will use the new behavior.
2. Keep the part ID, manifest, assets, parameter names, tag types and defaults.
   Map the existing logic to the closest [example](../examples/oip-script/).
3. In **Parts**, open **Edit Behavior**, replace the script and choose
   **Apply**. To edit a project folder directly, close the project, replace
   `behavior.js` (or the older `behavior.ts`) with `behavior.oips` in
   `parts/<part>/` and reopen it. Keep exactly one
   behavior file. If [`part.js`](part-authoring-guide.md#writing-a-part-as-one-partjs)
   generates the JavaScript, move it outside the part folder and remove this
   part from that build step. The CLI rejects folders with both source languages.
4. Check tag bindings in the Inspector. Press **Play** and compare the new
   outputs and motion with the original, including placements with different
   parameters. Repeat any [project tests](project-tests.md).

| JavaScript behavior | OIP Script equivalent |
| --- | --- |
| Static rig without callbacks | Keep the rig in the manifest and use `oip Fixture { passive; }`. |
| Persistent variables, edges and timers | Use `state`, `next`, `edge` and `timer` as in the [cycle counter](../examples/oip-script/cycle-counter/behavior.oips). |
| Reading a beam and driving a conveyor | Combine physical components and local feedback as in the [accumulation conveyor](../examples/oip-script/accumulation-conveyor/behavior.oips). |
| `ctx.zone`, `ctx.zoneAge`, `ctx.marked` | `zoneSensor`, one for each filter. See [cargo in a zone](part-authoring-guide.md#cargo-in-a-zone). |
| `ctx.mark`, `ctx.dress`, `ctx.join`, `ctx.become` | `zoneMark`, `zoneDress`, `zoneJoin`, `zoneProduct`. |
| `ctx.setDeckDrive`, or `ctx.setSurfaceSpeed` with a list | A `surfaceDrive` with `deck` for each belt. See [several belts](part-authoring-guide.md#several-belts-with-their-own-drives). |
| `ctx.setSubPose` with an index | `rowPose`. See [moving the items of a row](part-authoring-guide.md#moving-the-items-of-a-row). |
| `ctx.setSurfaceSpeed` and `ctx.setGrip` with an index | `rowPose` with `speedFrom` or `gripFrom`, in the same section. |
| `ctx.setSubPose` without an index | Joints in the manifest, one `positionDrive` with `targetFrom` for each. Chain sliding and turning joints through `frame` links for a pose with several axes. Links, grips and beams on the moved link follow. The joint moves one step after the script writes its target. |
| `ctx.drive`, `ctx.steer` | `vehicle`. See [driving the whole part](part-authoring-guide.md#driving-the-whole-part). |
| `ctx.rng` | A `state` and `floor`. See [random numbers](part-authoring-guide.md#random-numbers). The numbers differ from the ones JavaScript drew. |
| `ctx.readText`, `ctx.writeText` | `textMatch`, `textSource`. See [text tags](part-authoring-guide.md#text-tags). |
| Generating links or visual meshes | Use [`geometry`](part-authoring-guide.md#parametric-rig-links) for links and [`draw`](part-authoring-guide.md#procedural-meshes) for meshes. |

## Convert with an AI assistant

AI coding tools can translate most `behavior.js` scripts into `behavior.oips` quickly when given the compiler's exact
specification:

1. Over MCP in the desktop app, let the agent read the part (`get_catalog({ id, source: "all" })`) and the OIP Script
   specification (`get_part_sdk({ capabilities: "oip" })` plus the closest `example`). From a repository checkout, pass
   `manifest.json`, `behavior.js` and the JSON from `npm run check-part -- --capabilities`.
2. Ask it to keep the same part ID, parameter names, tag types and defaults, and to check the draft with `check_part`
   (or `npm run check-part -- <folder>`).
3. Verify the translated part against a checkpoint sequence (`check-part --test`) and your scene tests (`run_test` or
   `npm run test-project`) before replacing the original.

## Relay an array of PLC signals

The [JavaScript array example](part-authoring-guide.md#array-tags-in-javascript-callbacks)
uses `ctx.readTag` and `ctx.writeTag` in a loop. This replacement keeps the
Inspector fields `eyes` and `lamps` and their default PLC names `Eye` and `Lamp`.

```text
oip Relay {
  input eyes: [bool; 32] = "Eye";
  output lamps: [bool; 32] = "Lamp";
  for i in 0..len(eyes) {
    write lamps[i] = eyes[i];
  }
}
```

Save these [checkpoints](part-authoring-guide.md#component-checkpoints) as
`relay.json` to check the first and last channels and confirm that a lamp clears.

```json
[
  { "inputs": { "Eye[0]": true }, "expect": { "tags.Lamp[0]": true, "tags.Lamp[31]": false } },
  { "inputs": { "Eye[0]": false, "Eye[31]": true }, "expect": { "tags.Lamp[0]": false, "tags.Lamp[31]": true } }
]
```

From a repository checkout, substitute your part folder for `path/to/relay`.

```sh
npm run check-part -- path/to/relay --test relay.json --json
```

After converting the last placed JavaScript part, start a fresh run. Use
**Show Performance Read-out** to check the engine. Supported projects use
**Native** in the desktop app and **WebAssembly** in the browser. If you see
**Compatibility**, hover over the engine name to check the reason.
[Other requirements](unified-engine.md#browser-worker-selection), such as an
unsupported layout, can still select compatibility mode.
