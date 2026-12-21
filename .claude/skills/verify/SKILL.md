---
name: verify
description: Drive the oip-web editor end-to-end to verify a change - e2e Playwright script against the dev server, using the window.__oip test hook.
---

# Verifying oip-web editor changes

Use the repository's Playwright harness. See [end-to-end tests](../../../docs/e2e-and-budgets.md)
for server selection, rendering checks and performance budgets.

## Run a check

1. Start from [verify-shift-duplicate.mjs](../../../e2e/verify-shift-duplicate.mjs).
   Call `startServer()` and open a fresh browser context. Close the browser and call
   `vite.kill()` in `finally`.
2. Before navigation, use `page.addInitScript` to set
   `localStorage.setItem('oip-web/tutorial-done', '1')` in the test context so the tour
   cannot intercept pointer events.
3. Navigate to `http://localhost:<port>/app/?hook`. Use `sceneSettled(page)` from
   [e2e/_settle.mjs](../../../e2e/_settle.mjs) before driving the viewport.
4. Author the scene in-page via the hook: `__oip.getPackage('oip.belt-conveyor')`,
   `store.loadScene({version, parts, packages})`, `store.setTool('move')`, `store.select(id)`.
5. Drive gizmos with real mouse events. Find a handle by scanning
   `view.pickGizmoHandle(x, y)` around `view.worldToScreen(...)` of the part origin
   (see the scan loop in `verify-shift-duplicate.mjs` / `verify-snap-readout.mjs`).
   Convert meters→pixels via two `worldToScreen` probes 1 m apart.
6. Sample live state mid-drag with `page.evaluate` between `mouse.move` steps:
   store poses, DOM overlays, `controller.snap.candidate` (snap engaged?).

## What to check

- The transform readout label is an anonymous absolute-positioned `div` - find it by
  text (`textContent.startsWith('Move')`), it has no class.
- A belt conveyor overhangs its nominal run by about 0.085 m at each end (the end
  drum, half the default 0.17 m frame height), so belts placed exactly one run apart
  already touch → the overlap-override snap fires immediately.
- For screenshots that must SHOW overlays (readout, gizmo), use raw
  `page.screenshot()`; `cleanShot()` hides them (it's for scene-parity shots only).
- For a WebGPU check, use `launchWebGpu()` from
  [e2e/_webgpuBrowser.mjs](../../../e2e/_webgpuBrowser.mjs). The default headless browser
  can fall back to WebGL 2. Check `view.getStats().backend` before comparing results.
