# Standalone palletizer replay

Run `npm run build-viewer` from a checkout with Node 24, the npm dependencies
and Playwright Chromium installed. Open `dist-viewer/palletizer.html` directly
in a WebGL 2 browser. The HTML contains the player, the Rust renderer compiled
to WebAssembly, the scene, the recorded motion, fonts and license notices.
It can run offline. Keep `embed.html` beside it to try the iframe example.

The build runs the demo's control program and physics at 60 Hz and captures
every step from seconds 24 through 48. The clip includes the first
robot transfer. The Events menu seeks to the first pick and place commands.
Times on the scrubber start at zero. Playback stops at the last sample.
Press Play again to restart. The player respects reduced motion at startup.

Drag to orbit, right-drag or Shift-drag to pan, and scroll or pinch to zoom.
Click equipment to see its name and project ID. Use Space for play or pause,
the arrow keys to step, Top view to see the whole layout, and Reset to return
to the project's opening camera.

## Embed

Serve the HTML as a static file on a host that permits embedding. Give
the frame a height and width. The main editor's framing policy is unchanged.

```html
<iframe src="./palletizer.html" title="Palletizer replay"
        width="960" height="600" sandbox="allow-scripts" allowfullscreen></iframe>
```

For a host that needs click context, add `#selection` to the URL. The frame
then sends its parent a message with `type: "oip:selection"`, a part `id`,
display `name` and original simulation `time` in seconds. Clearing the
selection sends a null ID. See [embed.html](embed.html) for the source-window
check. The frame accepts no commands from the parent.

## ChatGPT and MCP Apps

The [demo server](mcp/server.mjs) offers a single read-only tool,
`show_palletizer`. It opens the replay paused. Ask for “the palletizer
from above at 3 seconds” to try it. Click the infeed and ask “which part
did I select?” A host supporting `ui/update-model-context` receives the
most recent selection, its name and ID, clip time and simulation time.
Clearing the selection sends a null ID. A subsequent tool call can use
`partId` to highlight it, `timeSeconds` from 0 to 24 and `view` of
`home` or `top`. The widget requests fullscreen only if the host offers it.

From the repository root, after building the standalone file, run

```sh
npm ci --prefix viewer/mcp --ignore-scripts
npm run build-viewer-mcp
npm run verify-viewer-mcp
npm run viewer:mcp
```

The MCP packages have their own lockfile. Use `npx tsc -b viewer/mcp` for
the widget typecheck. The local endpoint is `http://127.0.0.1:5198/mcp`.
The test uses an MCP client and a Chromium sandbox that simulates an Apps
host. It covers discovery, inputs, selection, display modes and the link
to the standalone replay when the host blocks WebAssembly.

### Temporary public preview

With [cloudflared](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
installed, run `npm run viewer:mcp:preview` or append
`-- path/to/cloudflared`. This command makes the fixed demo and MCP endpoint
public to anyone with the link for one hour. Ctrl+C ends the preview early.
It serves only the built display assets, recording, license notices and
standalone HTML listed by the demo build. It has no project upload, editor
connection, equipment control or file browsing. Keep the desktop agent
endpoint and development server private.

1. Copy the printed HTTPS URL ending in `/mcp`. To run the same browser
   checks over the tunnel, use `npm run verify-viewer-mcp -- <HTTPS-URL>`.
2. Follow [OpenAI's connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt)
   to add a custom MCP server in ChatGPT. Use the HTTPS URL and no authentication
   for this public demo. Check that only `show_palletizer` is listed.
3. Select the plugin in a new conversation and try the prompt above.
   Remove the temporary connection when done. Each preview gets a new URL.

For a separate HTTPS reverse proxy, set `OIP_VIEWER_ORIGIN` to its origin
without a trailing slash and `OIP_VIEWER_PORT` to its local upstream port,
then run `npm run viewer:mcp`. Forward the entire demo origin. The widget
fetches the recording, module, renderer and styles from that origin. Its
content policy allows only that origin for external resources and data.

## Development

- [Capture](../scripts/lib/capturePalletizer.ts) uses the editor's demo catalog and
  scene compiler at build time. The viewer receives geometry and texture pages,
  stable instance rows, camera data and absolute changes to the affected rows.
  The first sample can restore all moving rows for reverse seeks. The snapshot
  supports rigid cargo. It omits the PLC source, part scripts and physics state.
- [Playback](../src/render/embedded/playback.ts) interpolates position, rotation
  and scale between the 1,441 recorded samples. Visibility, colors and materials
  change on their recorded steps. The frame buttons go to the next or previous
  recorded sample, even from a fractional position.
- The [replay graphics settings](../src/render/embedded/quality.ts) use a single
  sample per pixel, 1024-pixel shadows and no floor reflections. The drawing
  buffer is limited to about one megapixel. The controls stay at the browser's
  native resolution.
- `npm run build-viewer -- --reuse` reuses the last local capture for player or
  controls work. Rebuild without this flag after changing the demo, capture or
  data layout. The packed bytes and the player are private to the same build.
- `npm run verify-viewer` checks the standalone file and the example in a
  cross-origin iframe. It blocks external dependencies and checks scene pixels
  after seeking, rewinding and moving the camera. Screenshots go to
  `e2e/out/viewer/`.
